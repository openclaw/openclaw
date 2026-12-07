import { defineDiscordVoiceTests } from "./voice-test-harness.test-support.js";

defineDiscordVoiceTests((h) => {
  const { expect, it } = h;

  it.each(["voice", "cross-guild", "user", "dm-channel", "group-dm"] as const)(
    "routes %s sessions with destination policy facts",
    async (kind) => {
      const client = h.createClient();
      const target = kind === "user" ? "user:2002" : "channel:2002";
      const targetChannel =
        kind === "dm-channel"
          ? { id: "2002", type: h.ChannelType.DM, recipients: [{ id: "3003" }] }
          : kind === "group-dm"
            ? { id: "2002", type: h.ChannelType.GroupDM, name: "Group" }
            : { id: "2002", guildId: "g2", type: h.ChannelType.GuildText, name: "Target Room" };
      client.fetchChannel.mockImplementation(
        async (id) =>
          (id === "1001"
            ? { id, guildId: "g1", type: h.ChannelType.GuildVoice, name: "Voice Room" }
            : targetChannel) as never,
      );
      const manager = h.createManager(
        h.makeVoiceConfig(
          kind === "voice"
            ? {}
            : {
                agentSession: { mode: "target", target },
              },
        ),
        client,
      );

      expect((await manager.join({ guildId: "g1", channelId: "1001" })).ok).toBe(true);
      const entry = h.getSessionEntry(manager);
      const expected =
        kind === "voice"
          ? {
              peer: { kind: "channel", id: "1001" },
              guildId: "g1",
              context: { groupId: "1001", groupSpace: "g1", groupChannel: "#voice-room" },
            }
          : kind === "cross-guild"
            ? {
                peer: { kind: "channel", id: "2002" },
                guildId: "g2",
                context: { groupId: "2002", groupSpace: "g2", groupChannel: "#target-room" },
              }
            : kind === "group-dm"
              ? {
                  peer: { kind: "group", id: "2002" },
                  guildId: undefined,
                  context: { groupId: "2002", groupChannel: "#group" },
                }
              : {
                  peer: { kind: "direct", id: kind === "user" ? "2002" : "3003" },
                  guildId: undefined,
                  context: {},
                };
      expect(h.resolveAgentRouteMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          peer: expected.peer,
          guildId: expected.guildId,
        }),
      );
      expect(entry.agentSessionContext).toEqual(expected.context);
    },
  );

  it("does not join when destination metadata is unavailable", async () => {
    const client = h.createClient();
    const fetchSource = client.fetchChannel.getMockImplementation()!;
    client.fetchChannel.mockImplementation(async (id) => {
      if (id === "2002") {
        throw new Error("destination unavailable");
      }
      return fetchSource(id);
    });
    const manager = h.createManager(
      h.makeVoiceConfig({ agentSession: { mode: "target", target: "channel:2002" } }),
      client,
    );
    expect((await manager.join({ guildId: "g1", channelId: "1001" })).ok).toBe(false);
    expect(manager["sessions"].has("g1")).toBe(false);
    expect(manager["voiceSessions"]["transports"].has("g1")).toBe(false);
  });
});
