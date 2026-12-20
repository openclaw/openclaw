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
  privatePage: false,
  omitOverwrites: false,
  partialOverwrite: false,
  owner: false,
  timeoutUntil: null as string | null,
  grantManager: false,
  guildPermissions: ViewChannel | SendMessagesInThreads,
  locked: false,
  memberStatus: 200,
  membership: { id: "1701", user_id: "sender-1" },
  parentGuild: "G1",
  parentId: "P1",
  listedParent: "P1",
  listedType: ChannelType.PrivateThread as ChannelType,
  missingLookup: "",
  missingCode: 10007,
  type: ChannelType.GuildPublicThread as ChannelType,
};
const scenario = { ...defaultScenario };

const privatePage = ["1705", "1704", "1703", "1702", "1701"].map((id) => ({
  id,
  type: ChannelType.PrivateThread,
  guild_id: "G1",
  parent_id: id === "1703" ? "P2" : "P1",
}));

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
      if (isGet && scenario.missingLookup && request.path?.endsWith(scenario.missingLookup)) {
        return { code: scenario.missingCode, message: "Lookup failed" };
      }
      if (isGet && request.path?.endsWith(Routes.guildActiveThreads("G1"))) {
        const threads = scenario.privatePage
          ? privatePage
          : [
              { id: "1701", type: scenario.listedType },
              { id: "1700", type: ChannelType.PublicThread },
            ].map(({ id, type }) => ({
              id,
              type,
              guild_id: "G1",
              parent_id: scenario.listedParent,
            }));
        return { threads, members: threads.map(({ id }) => ({ id })) };
      }
      if (isGet && scenario.privatePage) {
        for (const thread of privatePage) {
          if (request.path?.endsWith(Routes.channel(thread.id))) {
            return thread;
          }
          if (request.path?.endsWith(Routes.threadMembers(thread.id, "sender-1"))) {
            return thread.id === "1704"
              ? { code: 10007, message: "Unknown Member" }
              : { id: thread.id, user_id: "sender-1" };
          }
        }
      }
      if (isGet && request.path?.endsWith(Routes.threadMembers("1701", "sender-1"))) {
        if (scenario.memberStatus === 404) {
          return { code: scenario.missingCode, message: "Lookup failed" };
        }
        return scenario.memberStatus === 200 ? scenario.membership : { message: "Lookup failed" };
      }
      const sibling = request.path?.endsWith(Routes.channel("P2"));
      if (isGet && (sibling || request.path?.endsWith(Routes.channel("P1")))) {
        return {
          id: sibling ? "P2" : scenario.parentId,
          type: ChannelType.GuildText,
          guild_id: scenario.parentGuild,
          permission_overwrites: scenario.omitOverwrites
            ? undefined
            : scenario.partialOverwrite
              ? [{ id: "sender-1", type: 1, allow: "0" }]
              : sibling || scenario.denyView
                ? [{ id: "sender-1", type: 1, allow: "0", deny: ViewChannel.toString() }]
                : scenario.grantManager
                  ? [{ id: "sender-1", type: 1, allow: ManageThreads.toString(), deny: "0" }]
                  : [],
        };
      }
      if (isGet && request.path?.endsWith(Routes.guild("G1"))) {
        return {
          id: "G1",
          owner_id: scenario.owner ? "sender-1" : "owner-1",
          roles: [{ id: "G1", permissions: scenario.guildPermissions.toString() }],
        };
      }
      if (isGet && request.path?.endsWith(Routes.guildMember("G1", "sender-1"))) {
        return {
          user: { id: "sender-1" },
          roles: [],
          communication_disabled_until: scenario.timeoutUntil,
        };
      }
      return {
        id: request.path?.endsWith(Routes.channel("1701")) ? "1701" : "T1",
        type: scenario.type,
        guild_id: "G1",
        parent_id: "P1",
        thread_metadata: {
          archived: isGet || JSON.parse(request.body ?? "{}").archived,
          locked: scenario.locked,
        },
      };
    },
    status: (request) => {
      if (scenario.missingLookup && request.path?.endsWith(scenario.missingLookup)) {
        return 404;
      }
      return scenario.privatePage &&
        request.path?.endsWith(Routes.threadMembers("1704", "sender-1"))
        ? 404
        : request.method === "GET" &&
            ["T1", "1701"].some((id) =>
              request.path?.endsWith(Routes.threadMembers(id, "sender-1")),
            )
          ? scenario.memberStatus
          : 200;
    },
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
  function listThreads(page: { limit?: number; before?: string; channelId?: string } = {}) {
    return handleDiscordMessageAction({
      action: "thread-list",
      params: { guildId: "G1", ...page },
      cfg: scenario.privatePage
        ? {
            channels: {
              discord: {
                token: "token",
                groupPolicy: "open",
                guilds: { G1: { channels: { "*": { enabled: true } } } },
              },
            },
          }
        : cfg,
      conversationReadOrigin: "delegated",
      requesterAccountId: "default",
      requesterSenderId: "sender-1",
      toolContext: { currentChannelProvider: "discord", currentChannelId: "P1" },
    });
  }

  it("checks an absent guild member once and refreshes on the next list", async () => {
    scenario.privatePage = true;
    scenario.missingLookup = Routes.guildMember("G1", "sender-1");
    const hidden = await listThreads({ limit: 1 });
    expect(hidden.details).toMatchObject({
      complete: true,
      returnedCount: 0,
      threads: { threads: [], members: [] },
    });
    expect(loopback.requests.map(({ method, path }) => `${method} ${path}`).toSorted()).toEqual(
      [
        Routes.guildActiveThreads("G1"),
        Routes.channel("P1"),
        Routes.guild("G1"),
        Routes.guildMember("G1", "sender-1"),
      ]
        .map((path) => `GET /v10${path}`)
        .toSorted(),
    );
    scenario.missingLookup = "";
    const visible = await listThreads({ limit: 1 });
    expect(visible.details).toMatchObject({
      returnedCount: 1,
      hasMore: true,
      threads: { threads: [{ id: "1705" }], members: [{ id: "1705" }] },
    });
  });

  it.each([
    ["parent", Routes.channel("P1"), 10007],
    ["guild", Routes.guild("G1"), 10007],
    ["member", Routes.guildMember("G1", "sender-1"), 10013],
  ] as const)(
    "reports unexpected %s absence while verifying private threads",
    async (_name, lookup, code) => {
      scenario.privatePage = true;
      scenario.missingLookup = lookup;
      scenario.missingCode = code;
      await expect(listThreads()).rejects.toThrow("retry this listing");
    },
  );

  it.each([{ omitOverwrites: true }, { partialOverwrite: true }, { parentId: "P2" }])(
    "rejects an inconsistent scoped parent without fetching again for %o",
    async (overrides) => {
      Object.assign(scenario, { privatePage: true }, overrides);
      await expect(listThreads({ channelId: "P1" })).rejects.toThrow("retry this listing");
      expect(
        loopback.requests.filter(({ path }) => path?.endsWith(Routes.channel("P1"))),
      ).toHaveLength(1);
      expect(
        loopback.requests.filter(({ path }) => path?.includes("/thread-members/")),
      ).toHaveLength(0);
    },
  );

  it.each([undefined, "P1"])(
    "uses active thread identities and reuses requester permissions only within the page for %s",
    async (channelId) => {
      scenario.privatePage = true;
      const requests = () => loopback.requests.map(({ method, path }) => `${method} ${path}`);
      const shared = [
        Routes.guildActiveThreads("G1"),
        Routes.guild("G1"),
        Routes.guildMember("G1", "sender-1"),
        Routes.channel("P1"),
      ];
      const page = await listThreads({ limit: 2, channelId });
      const rows = [{ id: "1705" }, { id: "1702" }];
      expect(page.details).toMatchObject({
        returnedCount: 2,
        hasMore: true,
        nextBefore: "1702",
        threads: { threads: rows, members: rows },
      });
      const expected = [
        ...shared,
        ...(channelId ? [] : [Routes.channel("P2")]),
        ...["1705", "1704", "1702", "1701"].map((id) => Routes.threadMembers(id, "sender-1")),
      ];
      const firstRequests = requests();
      loopback.requests.length = 0;
      scenario.denyView = true;
      const nextPage = await listThreads({ limit: 2, before: "1702", channelId });
      expect(nextPage.details).toMatchObject({
        complete: true,
        returnedCount: 0,
        threads: { threads: [], members: [] },
      });
      expect(requests().toSorted()).toEqual(shared.map((path) => `GET /v10${path}`).toSorted());
      expect(firstRequests.toSorted()).toEqual(
        expected.map((path) => `GET /v10${path}`).toSorted(),
      );
    },
  );

  function membershipLookups() {
    return loopback.requests.filter(({ path }) =>
      path?.endsWith(Routes.threadMembers("1701", "sender-1")),
    );
  }

  it.each([
    ["empty membership", { membership: {} }, 1],
    ["wrong member", { membership: { id: "1701", user_id: "other" } }, 1],
    ["wrong thread", { membership: { id: "1702", user_id: "sender-1" } }, 1],
    [
      "missing overwrites",
      { omitOverwrites: true, guildPermissions: ViewChannel | ManageThreads },
      0,
    ],
    [
      "partial overwrite",
      { partialOverwrite: true, guildPermissions: ViewChannel | ManageThreads },
      0,
    ],
    ["missing guild", { parentGuild: undefined }, 0],
    ["different guild", { parentGuild: "G2" }, 0],
    ["different parent", { parentId: "P2" }, 0],
  ] as const)(
    "rejects inconsistent private visibility for %s",
    async (_name, overrides, lookups) => {
      Object.assign(scenario, { type: ChannelType.PrivateThread }, overrides);
      await expect(listThreads()).rejects.toThrow("retry this listing");
      expect(membershipLookups()).toHaveLength(lookups);
      expect(loopback.requests.every(({ method }) => method === "GET")).toBe(true);
    },
  );

  it.each([{ listedParent: "" }, { listedType: ChannelType.GuildText }])(
    "rejects incomplete inventory after guild policy lookup without checking members for %o",
    async (overrides) => {
      Object.assign(scenario, overrides);
      await expect(listThreads()).rejects.toThrow("incomplete thread page");
      expect(loopback.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
        `GET /v10${Routes.guild("G1")}`,
        `GET /v10${Routes.guildActiveThreads("G1")}`,
      ]);
    },
  );

  it.each(["owner", "administrator"])(
    "respects the guild %s exemption from parent overwrites",
    async (role) => {
      scenario.type = ChannelType.PrivateThread;
      scenario.omitOverwrites = true;
      scenario.owner = role === "owner";
      scenario.timeoutUntil = new Date(Date.now() + 60_000).toISOString();
      scenario.guildPermissions = scenario.owner ? 0n : PermissionFlagsBits.Administrator;
      expect((await listThreads()).details).toMatchObject({ complete: true, returnedCount: 2 });
      expect(membershipLookups()).toHaveLength(0);
    },
  );

  it.each([
    { status: 404, grantManager: false },
    { status: 200, grantManager: false },
    { status: 404, grantManager: true },
  ])(
    "checks private membership during a timeout (HTTP $status, overwrite=$grantManager)",
    async ({ status, grantManager }) => {
      scenario.type = ChannelType.PrivateThread;
      scenario.memberStatus = status;
      scenario.guildPermissions = grantManager ? ViewChannel : ViewChannel | ManageThreads;
      scenario.grantManager = grantManager;
      scenario.timeoutUntil = new Date(Date.now() + 60_000).toISOString();
      const ids = (status === 200 ? ["1701", "1700"] : ["1700"]).map((id) => ({ id }));
      expect((await listThreads()).details).toMatchObject({
        complete: true,
        returnedCount: ids.length,
        threads: { threads: ids, members: ids },
      });
      expect(membershipLookups()).toHaveLength(1);
    },
  );

  it("restores manager access after a timeout expires", async () => {
    scenario.type = ChannelType.PrivateThread;
    scenario.guildPermissions = ViewChannel | ManageThreads;
    scenario.timeoutUntil = new Date(Date.now() - 1000).toISOString();
    expect((await listThreads()).details).toMatchObject({ complete: true, returnedCount: 2 });
    expect(membershipLookups()).toHaveLength(0);
  });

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

  it("applies a timeout before authorizing an archive without overwrites", async () => {
    scenario.guildPermissions = ViewChannel | ManageThreads;
    scenario.omitOverwrites = true;
    scenario.timeoutUntil = new Date(Date.now() + 60_000).toISOString();
    await expect(control("thread-archive")).rejects.toThrow(/required permissions/);
    expect(patchRequests()).toHaveLength(0);
  });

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
