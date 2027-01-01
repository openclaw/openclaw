import type { DirectoryConfigParams } from "openclaw/plugin-sdk/directory-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { DISCORD_DIRECTORY_LOOKUP_TIMEOUT_MS } from "./api.js";
import { resolveDiscordDirectoryUserId } from "./directory-cache.js";
import { clearDiscordDirectoryCacheForTest } from "./directory-cache.test-support.js";
import { listDiscordDirectoryGroupsLive, listDiscordDirectoryPeersLive } from "./directory-live.js";
import { createDiscordLivePolicyReader } from "./monitor/live-policy.js";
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

const guilds = [
  { id: "g1", name: "Guild 1" },
  { id: "g2", name: "Guild 2" },
];

function groupRow(id: string, name: string) {
  return { kind: "group", id: `channel:${id}`, name, handle: `#${name}`, raw: { id, name } };
}

type Member = { user: { id: string; username: string; bot: boolean }; nick: string | null };
function peerRow(raw: Member, name: string, rank: number) {
  const { id, username } = raw.user;
  return { kind: "user", id: `user:${id}`, name, handle: `@${username}`, rank, raw };
}

function mockDirectoryResponses(responses: Record<string, unknown>) {
  const routes: Record<string, unknown> = { "/users/@me/guilds": guilds, ...responses };
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const { pathname, searchParams } = new URL(urlToString(input));
    if (pathname.endsWith("/members/search")) {
      expect(searchParams.get("query")).toBe("alice");
      expect(searchParams.get("limit")).toBe(responses.limit ?? "25");
    }
    return Response.json(routes[pathname.replace(/^\/api\/v\d+/u, "")] ?? []);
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

  it.each([undefined, 99, 20_000])(
    "aborts hanging directory reads at the configured budget (%s)",
    async (configured) => {
      vi.useFakeTimers();
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (_input, init) => hangingBodyResponse(init?.signal ?? undefined));

      const params = makeParams({ query: "general" });
      if (configured !== undefined) {
        params.cfg.timeouts = { "plugin.discord.directory-lookup": configured };
      }
      const rows = listDiscordDirectoryGroupsLive(params);
      const rejection = expect(rows).rejects.toThrow(/abort/i);

      const timeoutMs = configured ?? DISCORD_DIRECTORY_LOOKUP_TIMEOUT_MS;
      await vi.advanceTimersByTimeAsync(timeoutMs - 1);
      expect(fetchSpy.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await rejection;
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [79, 550, 79],
    [23_000, 65, 23_000],
    [undefined, 41, 10_000],
  ] as const)(
    "uses the reloaded policy's directory deadline (%s ms) instead of another runtime's %i ms",
    async (local, published, expected) => {
      vi.useFakeTimers();
      const key = "plugin.discord.directory-lookup";
      setRuntimeConfigSnapshot({ timeouts: { [key]: published } });
      onTestFinished(() => clearRuntimeConfigSnapshot());
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (_input, init) => hangingBodyResponse(init?.signal ?? undefined));
      const initial = makeParams().cfg;
      let current = initial;
      const read = createDiscordLivePolicyReader({
        cfg: initial,
        readConfig: () => current,
        accountId: "default",
        discordRestFetch: fetch,
      });
      await read();
      expect(fetchSpy).not.toHaveBeenCalled();
      const rules = { ops: { channels: { alerts: { enabled: false } } } };
      current = {
        channels: { discord: { ...initial.channels?.discord, guilds: rules } },
        ...(local === undefined ? {} : { timeouts: { [key]: local } }),
      };
      const pending = read();
      await vi.advanceTimersByTimeAsync(expected - 1);
      const signal = fetchSpy.mock.calls[0]?.[1]?.signal;
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
      expect((await pending).guildEntries).toEqual(rules);
      expect(fetchSpy).toHaveBeenCalledOnce();
    },
  );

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

  it("returns ranked peer results and caps member search by limit", async () => {
    const alice = { user: { id: "u1", username: "alice", bot: false }, nick: "Ali" };
    const bot = { user: { id: "u2", username: "alice-bot", bot: true }, nick: null };
    mockDirectoryResponses({
      limit: "2",
      "/users/@me/guilds": guilds.slice(0, 1),
      "/guilds/g1/members/search": [
        alice,
        bot,
        { user: { id: "u3", username: "ignored", bot: false }, nick: null },
      ],
    });

    const rows = await listDiscordDirectoryPeersLive(makeParams({ query: "alice", limit: 2 }));

    expect(rows).toEqual([peerRow(alice, "Ali", 1), peerRow(bot, "alice-bot", 0)]);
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
