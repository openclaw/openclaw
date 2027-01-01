import { ChannelType, type APIChannel } from "discord-api-types/v10";
import { describe, expect, it, vi } from "vitest";
import {
  buildDiscordDmTranscriptRoute,
  resolveDiscordOutboundSessionRoute,
} from "./outbound-session-route.js";

describe("resolveDiscordOutboundSessionRoute", () => {
  it("keeps explicit delivery thread ids without adding a session suffix", async () => {
    const route = await resolveDiscordOutboundSessionRoute({
      cfg: {},
      agentId: "main",
      target: "channel:123",
      threadId: "thread-1",
    });

    expect(route).toEqual({
      baseSessionKey: "agent:main:discord:channel:thread-1",
      chatType: "channel",
      from: "discord:channel:thread-1",
      peer: { kind: "channel", id: "thread-1" },
      recipientSessionExact: false,
      sessionKey: "agent:main:discord:channel:thread-1",
      threadId: "thread-1",
      to: "channel:thread-1",
    });
  });

  it("uses numeric thread channel ids as exact inbound sessions", async () => {
    const route = await resolveDiscordOutboundSessionRoute({
      cfg: {},
      agentId: "main",
      target: "channel:123",
      threadId: "456",
    });

    expect(route).toMatchObject({
      baseSessionKey: "agent:main:discord:channel:456",
      peer: { kind: "channel", id: "456" },
      recipientSessionExact: true,
      sessionKey: "agent:main:discord:channel:456",
      to: "channel:456",
    });
  });

  it("does not promote replyToId into Discord delivery thread metadata", async () => {
    const route = await resolveDiscordOutboundSessionRoute({
      cfg: {},
      agentId: "main",
      target: "channel:123",
      replyToId: "message-1",
    });

    expect(route).toEqual({
      baseSessionKey: "agent:main:discord:channel:123",
      chatType: "channel",
      from: "discord:channel:123",
      peer: { kind: "channel", id: "123" },
      recipientSessionExact: true,
      sessionKey: "agent:main:discord:channel:123",
      to: "channel:123",
    });
    expect(route?.threadId).toBeUndefined();
  });

  it("treats bare numeric outbound targets as channel routes", async () => {
    const route = await resolveDiscordOutboundSessionRoute({
      cfg: {},
      agentId: "main",
      target: "123",
    });

    expect(route).toMatchObject({
      baseSessionKey: "agent:main:discord:channel:123",
      chatType: "channel",
      from: "discord:channel:123",
      peer: { kind: "channel", id: "123" },
      sessionKey: "agent:main:discord:channel:123",
      to: "channel:123",
    });
  });

  it("does not claim channel names as canonical recipient sessions", async () => {
    const route = await resolveDiscordOutboundSessionRoute({
      cfg: {},
      agentId: "main",
      target: "channel:general",
    });

    expect(route?.recipientSessionExact).toBe(false);
  });

  it.each([
    { dmScope: "main" as const, sessionKey: "agent:main:main" },
    { dmScope: "per-channel-peer" as const, sessionKey: "agent:main:discord:direct:222" },
  ])("resolves a DM channel id to the recipient session under $dmScope", async (c) => {
    const fetchChannel = vi.fn(
      async () =>
        ({
          id: "111",
          type: ChannelType.DM,
          recipients: [{ id: "222" }],
        }) as unknown as APIChannel,
    );
    const route = await resolveDiscordOutboundSessionRoute({
      cfg: { session: { dmScope: c.dmScope } },
      agentId: "main",
      target: "channel:111",
      fetchChannel,
    });

    expect(fetchChannel).toHaveBeenCalledWith("111");
    expect(route).toMatchObject({
      baseSessionKey: c.sessionKey,
      chatType: "direct",
      from: "discord:222",
      peer: { kind: "direct", id: "222" },
      recipientSessionExact: true,
      sessionKey: c.sessionKey,
      to: "user:222",
    });
  });

  it("keeps guild channels on the channel route", async () => {
    const route = await resolveDiscordOutboundSessionRoute({
      cfg: {},
      agentId: "main",
      target: "channel:333",
      fetchChannel: async () =>
        ({ id: "333", type: ChannelType.GuildText, guild_id: "999" }) as unknown as APIChannel,
    });

    expect(route).toMatchObject({
      chatType: "channel",
      peer: { kind: "channel", id: "333" },
      sessionKey: "agent:main:discord:channel:333",
      to: "channel:333",
    });
  });

  it("keeps the channel route when DM metadata is unavailable or ambiguous", async () => {
    for (const fetchChannel of [
      async () => {
        throw new Error("unavailable");
      },
      async () =>
        ({
          id: "444",
          type: ChannelType.DM,
          recipients: [{ id: "222" }, { id: "555" }],
        }) as unknown as APIChannel,
    ]) {
      const route = await resolveDiscordOutboundSessionRoute({
        cfg: {},
        agentId: "main",
        target: "channel:444",
        fetchChannel,
      });
      expect(route).toMatchObject({
        chatType: "channel",
        peer: { kind: "channel", id: "444" },
        sessionKey: "agent:main:discord:channel:444",
      });
    }
  });

  it("does not look up channel metadata for explicit thread targets", async () => {
    const fetchChannel = vi.fn(async () => undefined);
    const route = await resolveDiscordOutboundSessionRoute({
      cfg: {},
      agentId: "main",
      target: "channel:111",
      threadId: "666",
      fetchChannel,
    });

    expect(fetchChannel).not.toHaveBeenCalled();
    expect(route).toMatchObject({
      chatType: "channel",
      peer: { kind: "channel", id: "666" },
    });
  });

  it("does not look up channel metadata for directory entries", async () => {
    const fetchChannel = vi.fn(async () => undefined);
    const route = await resolveDiscordOutboundSessionRoute({
      cfg: {},
      agentId: "main",
      target: "channel:111",
      resolvedTarget: { kind: "channel", source: "directory" },
      fetchChannel,
    });

    expect(fetchChannel).not.toHaveBeenCalled();
    expect(route).toMatchObject({
      chatType: "channel",
      peer: { kind: "channel", id: "111" },
      sessionKey: "agent:main:discord:channel:111",
    });
  });

  it("keeps the channel route when DM metadata carries a guild id", async () => {
    const route = await resolveDiscordOutboundSessionRoute({
      cfg: {},
      agentId: "main",
      target: "channel:111",
      fetchChannel: async () =>
        ({
          id: "111",
          type: ChannelType.DM,
          guild_id: "999",
          recipients: [{ id: "222" }],
        }) as unknown as APIChannel,
    });

    expect(route).toMatchObject({
      chatType: "channel",
      peer: { kind: "channel", id: "111" },
    });
  });

  it("pins DM replies to the effective session instead of the global dmScope", async () => {
    const route = await buildDiscordDmTranscriptRoute({
      cfg: { session: { dmScope: "main" } },
      agentId: "main",
      userId: "222",
      sessionKey: "agent:main:discord:direct:222:isolated-binding",
    });

    expect(route).toMatchObject({
      baseSessionKey: "agent:main:discord:direct:222:isolated-binding",
      chatType: "direct",
      peer: { kind: "direct", id: "222" },
      sessionKey: "agent:main:discord:direct:222:isolated-binding",
      to: "user:222",
    });
  });
});
