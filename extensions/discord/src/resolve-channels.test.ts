import { ChannelType } from "discord-api-types/v10";
import { withFetchPreconnect } from "openclaw/plugin-sdk/test-env";
import { describe, expect, it } from "vitest";
import { resolveDiscordChannelAllowlist } from "./resolve-channels.js";
import { jsonResponse, urlToString } from "./test-http-helpers.js";

type Channel = { id: string; name: string; guild_id: string; type: number };
const channel = (id: string, name = "general", guild_id = "111", type = 0): Channel => ({
  id,
  name,
  guild_id,
  type,
});

function resolve(
  entries: string[],
  options: {
    guilds?: { id: string; name: string }[];
    channels?: Channel[];
    lookup?: (id: string) => Response;
  } = {},
) {
  const guilds = options.guilds ?? [{ id: "111", name: "Test Server" }];
  return resolveDiscordChannelAllowlist({
    token: "test",
    entries,
    fetcher: withFetchPreconnect(async (input) => {
      const url = urlToString(input);
      if (url.endsWith("/users/@me/guilds")) {
        return jsonResponse(guilds);
      }
      if (options.channels && guilds.some(({ id }) => url.endsWith(`/guilds/${id}/channels`))) {
        return jsonResponse(options.channels);
      }
      return (
        (/\/channels\/[^/]+$/.test(url)
          ? options.lookup?.(url.split("/").at(-1) ?? "")
          : undefined) ?? new Response("not found", { status: 404 })
      );
    }),
  });
}

describe("resolveDiscordChannelAllowlist", () => {
  it("leaves ambiguous guild and channel rules unresolved", async () => {
    const guilds = [
      { id: "111", name: "Ops" },
      { id: "222", name: "Ops" },
    ];
    expect(
      await resolve(["ops", "ops/general", "111/general"], { guilds, channels: [channel("333")] }),
    ).toMatchObject([
      { resolved: false, ambiguousGuildIds: ["111", "222"] },
      { resolved: false, ambiguousGuildIds: ["111", "222"] },
      { resolved: true, guildId: "111" },
    ]);
  });

  it("prefers a matching guild channel over a public thread", async () => {
    const res = await resolve(["My Guild/general"], {
      guilds: [{ id: "g1", name: "My Guild" }],
      channels: [
        channel("thread-1", "general", "g1", ChannelType.PublicThread),
        channel("c1", "general", "g1"),
        channel("c2", "random", "g1"),
      ],
    });
    expect(res[0]).toMatchObject({ resolved: true, guildId: "g1", channelId: "c1" });
  });

  describe.each([
    ["Japanese", "雑談", "お知らせ", "助手"],
    ["Cyrillic", "разговор", "новости", "помощь"],
    ["Chinese", "聊天", "公告", "助手"],
    ["Korean", "대화", "공지", "도움"],
    ["Arabic", "دردشة", "أخبار", "مساعدة"],
    ["Hebrew", "שיחה", "חדשות", "עזרה"],
  ])("%s channel names", (_script, target, decoy, missing) => {
    it.each(["", "-ops"].flatMap((suffix) => [0, 1, 2].map((position) => ({ suffix, position }))))(
      "keeps identity with suffix=$suffix at position $position",
      async ({ suffix, position }) => {
        const targetName = target + suffix;
        const missingName = missing + suffix;
        const channels = [
          channel("other-1", decoy + suffix),
          channel("other-2", decoy + decoy + suffix),
        ];
        channels.splice(position, 0, channel("target", targetName));

        expect(
          await resolve([`111/${targetName}`, `111/${missingName}`], { channels }),
        ).toMatchObject([
          { resolved: true, guildId: "111", channelId: "target", channelName: targetName },
          { resolved: false, guildId: "111", channelName: missingName },
        ]);
      },
    );
  });

  it("preserves ASCII aliases and rejects emoji-only channel names", async () => {
    const entries = ["111/alerts", "111/general", "111/ops", "111/\u26A0\uFE0F"];
    const res = await resolve(entries, {
      channels: [
        channel("c3", "\u26A0\uFE0F-alerts"),
        channel("c4", "общий-general"),
        channel("c5", "чат-ops"),
        channel("c6", "ops"),
        channel("c7", "\u2757\uFE0F"),
      ],
    });
    expect(res.map(({ resolved, channelId }) => ({ resolved, channelId }))).toEqual([
      { resolved: true, channelId: "c3" },
      { resolved: true, channelId: "c4" },
      { resolved: true, channelId: "c5" },
      { resolved: false, channelId: undefined },
    ]);
  });

  it("reports unresolved when channel id belongs to a different guild", async () => {
    const res = await resolve(["111/222"], {
      guilds: [
        { id: "111", name: "Guild One" },
        { id: "333", name: "Guild Two" },
      ],
      lookup: (id) =>
        id === "222"
          ? jsonResponse(channel("222", "general", "333"))
          : new Response("not found", { status: 404 }),
    });
    expect(res[0]).toEqual({
      input: "111/222",
      resolved: false,
      guildId: "111",
      guildName: "Guild One",
      channelId: "222",
      channelName: "general",
      note: "channel belongs to guild Guild Two",
    });
  });

  it("resolves numeric channel id when guild is specified by name", async () => {
    const res = await resolve(["My Guild/444555666"], {
      guilds: [{ id: "111", name: "My Guild" }],
      channels: [channel("444555666")],
    });
    expect(res[0]).toMatchObject({ resolved: true, channelId: "444555666" });
  });

  it.each([
    { status: 404, failedId: "999000111", message: "not found" },
    { status: 403, failedId: "777888999", message: "Missing Access" },
  ])(
    "keeps resolving a batch after a $status channel lookup",
    async ({ status, failedId, message }) => {
      const res = await resolve([`111/${failedId}`, "111/444555666"], {
        channels: [channel("444555666")],
        lookup: (id) =>
          id === failedId
            ? new Response(message, { status })
            : id === "444555666"
              ? jsonResponse(channel("444555666"))
              : new Response("not found", { status: 404 }),
      });
      expect(res).toHaveLength(2);
      expect(res).toMatchObject([
        { resolved: false, channelId: failedId, guildId: "111" },
        { resolved: true, channelId: "444555666" },
      ]);
    },
  );

  it("falls back to name matching when numeric channel name is not a valid ID", async () => {
    const res = await resolve(["111/2024"], { channels: [channel("c1", "2024"), channel("c2")] });
    expect(res[0]).toMatchObject({
      resolved: true,
      guildId: "111",
      channelId: "c1",
      channelName: "2024",
    });
  });

  it.each(["222222222222222222", "#222222222222222222"])(
    "keeps %s unresolved beside a channel with that name",
    async (key) => {
      const res = await resolve([`111/${key}`], {
        channels: [channel("c1", "222222222222222222")],
      });
      expect(res[0]).toMatchObject({ resolved: false, guildId: "111" });
    },
  );

  it.each([
    ["📌-222222222222222222", "📌-222222222222222222"],
    ["222222222222222222222", "222222222222222222222"],
  ])("resolves %s by name", async (key, name) => {
    const res = await resolve([`111/${key}`], { channels: [channel("c1", name)] });
    expect(res[0]).toMatchObject({ resolved: true, guildId: "111", channelId: "c1" });
  });

  it("resolves a # ID to the channel with that ID", async () => {
    const res = await resolve(["111/#222222222222222222"], {
      channels: [channel("c1", "222222222222222222"), channel("222222222222222222", "ops")],
    });
    expect(res[0]).toMatchObject({ resolved: true, channelId: "222222222222222222" });
  });

  it("does not fall back to name matching when channel payload is malformed", async () => {
    const res = await resolve(["111/2024"], {
      channels: [channel("c1", "2024")],
      lookup: (id) =>
        id === "2024"
          ? jsonResponse({ id: "2024", name: "unknown", type: 0 })
          : new Response("not found", { status: 404 }),
    });
    expect(res[0]).toMatchObject({ resolved: false, channelId: "2024", guildId: "111" });
  });

  it("resolves guild: prefixed id as guild (not channel)", async () => {
    const res = await resolve(["guild:111222333444555666"], {
      guilds: [{ id: "111222333444555666", name: "Guild One" }],
      lookup: () => {
        throw new Error("guild id was incorrectly routed to /channels/");
      },
    });
    expect(res[0]).toMatchObject({ resolved: true, guildId: "111222333444555666" });
    expect(res[0]?.channelId).toBeUndefined();
  });

  it("bare numeric guild id is misrouted as channel id (regression)", async () => {
    const res = await resolve(["999"], {
      guilds: [{ id: "999", name: "My Server" }],
      lookup: () => new Response(JSON.stringify({ message: "Unknown Channel" }), { status: 404 }),
    });
    expect(res[0]).toMatchObject({ resolved: false, channelId: "999" });
    expect(res[0]?.guildId).toBeUndefined();
  });
});
