import type { DirectoryConfigParams } from "openclaw/plugin-sdk/directory-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DISCORD_DIRECTORY_LOOKUP_TIMEOUT_MS } from "./api.js";
import { resolveDiscordDirectoryUserId } from "./directory-cache.js";
import { clearDiscordDirectoryCacheForTest } from "./directory-cache.test-support.js";
import { listDiscordDirectoryGroupsLive, listDiscordDirectoryPeersLive } from "./directory-live.js";
import { urlToString } from "./test-http-helpers.js";

function makeParams(
  overrides: Partial<DirectoryConfigParams> = {},
  token = "test-token",
): DirectoryConfigParams {
  return {
    cfg: { channels: { discord: { token } } },
    accountId: "default",
    ...overrides,
  };
}

const fullGuildPage = Array.from({ length: 200 }, (_, index) => ({
  id: `g${index + 1}`,
  name: `Guild ${index + 1}`,
}));

function groupRow(id: string, name: string) {
  return { kind: "group", id: `channel:${id}`, name, handle: `#${name}`, raw: { id, name } };
}

type Member = { user: { id: string; username: string; bot: boolean }; nick: string | null };
function peerRow(raw: Member, name: string, rank: number) {
  const { id, username } = raw.user;
  return { kind: "user", id: `user:${id}`, name, handle: `@${username}`, rank, raw };
}

function mockDirectoryResponses(responses: Record<string, unknown>) {
  const routes: Record<string, unknown> = {
    "/users/@me/guilds": fullGuildPage.slice(0, 2),
    ...responses,
  };
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const { pathname, search, searchParams } = new URL(urlToString(input));
    if (pathname.endsWith("/members/search")) {
      expect(searchParams.get("query")).toBe("alice");
      expect(searchParams.get("limit")).toBe(responses.limit ?? "25");
    }
    const path = pathname.replace(/^\/api\/v\d+/u, "");
    return Response.json(routes[path === "/users/@me/guilds" ? path + search : path] ?? []);
  });
}

function hangingBodyResponse(signal?: AbortSignal): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("["));
        signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      },
    }),
  );
}

describe("discord directory live lookups", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubEnv("DISCORD_BOT_TOKEN", "");
    clearDiscordDirectoryCacheForTest();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it.each([
    ["groups without a token", listDiscordDirectoryGroupsLive, "general", ""],
    ["peers without a query", listDiscordDirectoryPeersLive, "  ", "test-token"],
  ] as const)(
    "returns an empty directory for %s without fetching",
    async (_name, lookup, query, token) => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      expect(await lookup(makeParams({ query }, token))).toStrictEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it("finds a group by its full directory or bare ID but not by an ID fragment", async () => {
    const id = "123456789012345678";
    mockDirectoryResponses({ "/guilds/g1/channels": [{ id, name: "general" }] });
    const find = async (query: string) =>
      (await listDiscordDirectoryGroupsLive(makeParams({ query }))).map((row) => row.id);
    const printed = `channel:${id}`;
    expect(await find(printed)).toEqual([printed]);
    expect(await find(id)).toEqual([printed]);
    expect(await find(id.slice(1, 4))).toEqual([]);
  });

  it("aborts hanging group directory response bodies after the lookup timeout", async () => {
    vi.useFakeTimers();
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_input, init) => hangingBodyResponse(init?.signal ?? undefined));

    const rows = listDiscordDirectoryGroupsLive(makeParams({ query: "general" }));
    const rejection = expect(rows).rejects.toThrow(/abort/i);

    await vi.advanceTimersByTimeAsync(DISCORD_DIRECTORY_LOOKUP_TIMEOUT_MS);
    await rejection;
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("filters group channels by query and respects limit", async () => {
    mockDirectoryResponses({
      "/guilds/g1/channels": [
        { id: "c1", name: "general" },
        { id: "c2", name: "random" },
      ],
      "/guilds/g2/channels": [
        { id: "c3", name: "announcements" },
        { id: "c4", name: "雑談" },
      ],
    });

    const rows = await listDiscordDirectoryGroupsLive(makeParams({ query: "an", limit: 2 }));

    expect(rows).toEqual([groupRow("c2", "random"), groupRow("c3", "announcements")]);
    await expect(listDiscordDirectoryGroupsLive(makeParams({ query: "雑談" }))).resolves.toEqual([
      groupRow("c4", "雑談"),
    ]);
  });

  it.each([
    ["groups", listDiscordDirectoryGroupsLive, "channel:c1"],
    ["peers", listDiscordDirectoryPeersLive, "user:u1"],
  ] as const)("finds %s on the next guild page", async (_kind, lookup, id) => {
    mockDirectoryResponses({
      limit: "1",
      "/users/@me/guilds": fullGuildPage,
      "/users/@me/guilds?after=g200": [{ id: "g201", name: "Guild 201" }],
      "/guilds/g201/channels": [{ id: "c1", name: "alice" }],
      "/guilds/g201/members/search": [{ user: { id: "u1", username: "alice" } }],
    });

    const rows = await lookup(makeParams({ query: "alice", limit: 1 }));

    expect(rows.map((row) => row.id)).toEqual([id]);
  });

  it("rejects partial results when a full guild page lacks a cursor", async () => {
    mockDirectoryResponses({
      "/users/@me/guilds": [...fullGuildPage.slice(0, -1), {}],
      "/guilds/g1/channels": [{ id: "c1", name: "general" }],
    });

    await expect(listDiscordDirectoryGroupsLive(makeParams({ limit: 2 }))).rejects.toThrow(
      /incomplete server directory/,
    );
  });

  it("returns ranked peers without fetching another guild page once the limit is met", async () => {
    const alice = { user: { id: "u1", username: "alice", bot: false }, nick: "Ali" };
    const bot = { user: { id: "u2", username: "alice-bot", bot: true }, nick: null };
    const fetchSpy = mockDirectoryResponses({
      limit: "2",
      "/users/@me/guilds": fullGuildPage,
      "/guilds/g1/members/search": [
        alice,
        bot,
        { user: { id: "u3", username: "ignored", bot: false }, nick: null },
      ],
    });

    const rows = await listDiscordDirectoryPeersLive(makeParams({ query: "alice", limit: 2 }));

    expect(rows).toEqual([peerRow(alice, "Ali", 1), peerRow(bot, "alice-bot", 0)]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("does not turn one shared-guild user into ambiguous outbound matches", async () => {
    const fetchSpy = mockDirectoryResponses({
      "/guilds/g1/members/search": [
        { user: { id: "101", username: "alice" }, nick: "first-alice" },
      ],
      "/guilds/g2/members/search": [
        { user: { id: "101", username: "alice" }, nick: "second-alice" },
      ],
    });

    const rows = await listDiscordDirectoryPeersLive(makeParams({ query: "alice" }));

    expect(rows.map((entry) => entry.id)).toEqual(["user:101"]);
    expect(rows.filter((entry) => entry.handle === "@alice")).toHaveLength(1);
    expect(
      ["first-alice", "second-alice"].map((handle) =>
        resolveDiscordDirectoryUserId({ accountId: "default", handle }),
      ),
    ).toEqual(["101", "101"]);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });
});
