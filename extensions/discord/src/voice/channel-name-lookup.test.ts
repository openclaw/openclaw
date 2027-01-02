import { beforeEach, vi } from "vitest";
import { defineDiscordVoiceTests } from "./voice-test-harness.test-support.js";

const { sendMessageDiscord } = vi.hoisted(() => ({ sendMessageDiscord: vi.fn() }));
vi.mock("../send.outbound.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../send.outbound.js")>()),
  sendMessageDiscord,
}));

defineDiscordVoiceTests((h) => {
  const { expect, it } = h;
  const PARENT = "200200200200200200";
  const THREAD = "300300300300300300";
  const deny = { tools: { deny: ["exec"] } };
  const open = { users: ["*"] };

  beforeEach(() => {
    sendMessageDiscord.mockReset();
  });

  async function join(
    target: string | undefined,
    channels: Record<string, object>,
    parentId: string | undefined = PARENT,
    access: object = {},
  ) {
    const unavailable = new Set<string>();
    const names = new Map([["1001", "lobby"]]);
    const client = h.createClient();
    client.fetchChannel.mockImplementation(async (id) => {
      if (unavailable.has(id)) {
        throw new Error("Discord is unavailable");
      }
      return {
        id,
        guildId: "g1",
        ...(id === THREAD
          ? { type: h.ChannelType.PublicThread, name: "topic", ...(parentId ? { parentId } : {}) }
          : id === PARENT
            ? { type: h.ChannelType.GuildText, name: "lobby" }
            : { type: h.ChannelType.GuildVoice, name: names.get(id) }),
      } as never;
    });
    const discord = h.makeVoiceConfig(target ? { agentSession: { mode: "target", target } } : {}, {
      groupPolicy: "open",
      allowFrom: ["*"],
      ...access,
    });
    const manager = h.createManager(discord, client, {
      channels: { discord: { guilds: { g1: { channels } } } },
    });
    return {
      names,
      unavailable,
      fetchChannel: client.fetchChannel,
      connect: () => manager.join({ guildId: "g1", channelId: "1001" }),
      speak: async () => {
        const entry = h.getSessionEntry(manager);
        const context = await manager["receive"].resolveDiscordVoiceIngressContext(
          entry,
          "100000000000000011",
        );
        return { admitted: context !== null, ...entry.agentSessionContext };
      },
    };
  }

  it("keeps the name from joining when the first lookup fails", async () => {
    const voice = await join(undefined, { lobby: deny });
    expect((await voice.connect()).ok).toBe(true);
    voice.unavailable.add("1001");
    expect(await voice.speak()).toMatchObject({ admitted: true, groupChannel: "lobby" });
    expect(sendMessageDiscord).not.toHaveBeenCalled();
  });

  it.each([
    {
      rule: "a new rule that leaves the speaker out",
      next: { users: ["1"] },
      admitted: [true, false],
    },
    { rule: "a disabled rule", next: { enabled: false }, admitted: [true, false] },
    {
      rule: "a new rule that lists the speaker",
      next: open,
      first: { users: ["1"] },
      admitted: [false, true],
    },
  ])("follows $rule after a rename", async ({ next, first = open, admitted }) => {
    const channels = { lobby: first, lounge: next };
    const voice = await join(undefined, channels, PARENT, {
      allowFrom: [],
      guilds: { g1: { channels } },
    });
    expect((await voice.connect()).ok).toBe(true);
    expect((await voice.speak()).admitted).toBe(admitted[0]);
    voice.names.set("1001", "lounge");
    voice.unavailable.add("1001");
    expect(await voice.speak()).toMatchObject({ admitted: admitted[0], groupChannel: "lobby" });
    voice.unavailable.clear();
    voice.fetchChannel.mockClear();
    expect((await voice.speak()).admitted).toBe(admitted[1]);
    expect(voice.fetchChannel).toHaveBeenCalledOnce();
  });

  it.each([
    { rule: "tools", lobby: deny },
    { rule: "tools by sender", lobby: { toolsBySender: { "*": deny.tools } } },
  ])(
    "asks to try again while a parent name with $rule is unknown, then recovers",
    async ({ lobby }) => {
      const voice = await join(`channel:${THREAD}`, { lobby });
      voice.unavailable.add(PARENT);
      expect((await voice.connect()).ok).toBe(true);
      expect((await voice.speak()).admitted).toBe(false);
      expect(sendMessageDiscord).toHaveBeenCalledExactlyOnceWith(
        "channel:1001",
        expect.stringContaining("I can’t reach Discord right now. Please try again in a moment."),
        expect.anything(),
      );
      voice.unavailable.clear();
      expect(await voice.speak()).toMatchObject({ admitted: true, groupChannel: "lobby" });
      expect(sendMessageDiscord).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { name: "known", target: undefined, failing: "1001", joined: [], lookups: 1 },
    { name: "missing", target: `channel:${THREAD}`, failing: PARENT, joined: [PARENT], lookups: 2 },
    {
      name: "known for a direct message",
      target: "user:2002",
      failing: "1001",
      joined: [],
      lookups: 1,
    },
  ])(
    "asks Discord $lookups time(s) when the lookup fails and the name is $name",
    async ({ target, failing, joined, lookups }) => {
      const voice = await join(target, {});
      joined.forEach((id) => voice.unavailable.add(id));
      expect((await voice.connect()).ok).toBe(true);
      voice.unavailable.add(failing);
      voice.fetchChannel.mockClear();
      expect((await voice.speak()).admitted).toBe(true);
      expect(voice.fetchChannel.mock.calls.filter(([id]) => id === failing)).toHaveLength(lookups);
    },
  );

  it("never uses a thread's title as its channel name", async () => {
    const voice = await join(`channel:${THREAD}`, { topic: deny }, "");
    expect((await voice.connect()).ok).toBe(true);
    const spoken = await voice.speak();
    expect(spoken.admitted).toBe(false);
    expect(spoken.groupChannel).toBeUndefined();
  });

  it.each<{ rules: string; channels: Record<string, object> }>([
    { rules: "no rules", channels: {} },
    { rules: "only a wildcard", channels: { "*": deny } },
    { rules: "a rule by name without tools", channels: { lobby: { requireMention: true } } },
    { rules: "a rule by the parent's id", channels: { [PARENT]: deny, lobby: deny } },
    { rules: "a rule by the thread's id", channels: { [THREAD]: deny, lobby: deny } },
  ])("keeps going without the parent's name with $rules", async ({ channels }) => {
    const voice = await join(`channel:${THREAD}`, channels);
    voice.unavailable.add(PARENT);
    expect((await voice.connect()).ok).toBe(true);
    expect(await voice.speak()).toMatchObject({ admitted: true, groupParentId: PARENT });
    expect(sendMessageDiscord).not.toHaveBeenCalled();
  });

  it("does not need a channel name for a direct message target", async () => {
    const voice = await join("user:2002", { lobby: deny });
    expect((await voice.connect()).ok).toBe(true);
    voice.unavailable.add("1001");
    expect(await voice.speak()).toEqual({ admitted: true });
    expect(sendMessageDiscord).not.toHaveBeenCalled();
  });
});
