import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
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
    mode: "stt-tts" | "bidi" = "stt-tts",
  ) {
    const names = new Map([
      [PARENT, "lobby"],
      ["1001", "lobby"],
    ]);
    const unavailable = new Set<string>();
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
            ? { type: h.ChannelType.GuildText, name: names.get(id) }
            : { type: h.ChannelType.GuildVoice, name: names.get(id) }),
      } as never;
    });
    const discord = h.makeVoiceConfig(
      { mode, ...(target ? { agentSession: { mode: "target", target } } : {}) },
      {
        groupPolicy: "open",
        allowFrom: ["*"],
        ...access,
      },
    );
    const manager = h.createManager(discord, client, {
      channels: { discord: { guilds: { g1: { channels } } } },
    });
    const { DiscordVoiceGuildCreateListener, DiscordVoiceRenameListener } = h.listenersModule;
    return {
      names,
      unavailable,
      renamed: async (changes: Array<{ id: string; name: string }>) => {
        for (const change of changes) {
          await new DiscordVoiceRenameListener(manager).handle(change);
        }
      },
      reconnected: (list: Array<{ id: string; name: string }>) =>
        new DiscordVoiceGuildCreateListener(manager).handle(
          { id: "g1", unavailable: false, channels: list } as never,
          client as never,
        ),
      fetchChannel: client.fetchChannel,
      connect: () => manager.join({ guildId: "g1", channelId: "1001" }),
      leave: () => manager.leave({ guildId: "g1" }),
      speak: async () => {
        const entry = h.getSessionEntry(manager);
        const context = await manager["receive"].resolveDiscordVoiceIngressContext(
          entry,
          "100000000000000011",
        );
        return {
          admitted: context !== null,
          inTarget: context?.session === entry,
          ...context?.session.agentSessionContext,
        };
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
    voice.fetchChannel.mockClear();
    expect((await voice.speak()).admitted).toBe(admitted[0]);
    await voice.renamed([{ id: "1001", name: "lounge" }]);
    expect((await voice.speak()).admitted).toBe(admitted[1]);
    expect(voice.fetchChannel).not.toHaveBeenCalled();
  });

  it.each([
    { place: "the voice channel", target: undefined, id: "1001", mode: "stt-tts" },
    { place: "the target channel", target: `channel:${PARENT}`, id: PARENT, mode: "stt-tts" },
    { place: "the target thread's parent", target: `channel:${THREAD}`, id: PARENT, mode: "bidi" },
  ] as const)("follows a rename of $place while joining in $mode", async ({ target, id, mode }) => {
    const voice = await join(target, { lobby: deny }, PARENT, {}, mode);
    const connecting = createDeferred<void>();
    const connected = createDeferred<void>();
    const wait = async () => {
      connecting.resolve();
      await connected.promise;
    };
    if (mode === "bidi") {
      h.realtimeSessionMock.connect.mockImplementationOnce(wait);
    } else {
      h.entersStateMock.mockImplementationOnce(wait as never);
    }
    const joining = voice.connect();
    await connecting.promise;
    voice.names.set(id, "lounge");
    await voice.renamed([{ id, name: "lounge" }]);
    connected.resolve();
    expect((await joining).ok).toBe(true);
    expect((await voice.speak()).groupChannel).toBe("lounge");
  });

  it("joins and answers while the name check after joining hangs", async () => {
    const voice = await join(`channel:${PARENT}`, { lobby: deny });
    voice.fetchChannel.mockImplementationOnce(voice.fetchChannel.getMockImplementation()!);
    voice.fetchChannel.mockImplementationOnce(voice.fetchChannel.getMockImplementation()!);
    voice.fetchChannel.mockReturnValue(new Promise(() => {}));
    expect((await voice.connect()).ok).toBe(true);
    expect(await voice.speak()).toMatchObject({ admitted: true, groupChannel: "lobby" });
  });

  it.each([
    { later: "renames back", rejoin: false },
    { later: "a new call", rejoin: true },
  ])("ignores a late name lookup after $later", async ({ rejoin }) => {
    const voice = await join(undefined, { lobby: deny });
    const late = createDeferred<unknown>();
    voice.fetchChannel.mockImplementationOnce(voice.fetchChannel.getMockImplementation()!);
    voice.fetchChannel.mockReturnValueOnce(late.promise as never);
    expect((await voice.connect()).ok).toBe(true);
    if (rejoin) {
      await voice.leave();
      expect((await voice.connect()).ok).toBe(true);
    } else {
      await voice.renamed([{ id: "1001", name: "lounge" }]);
      await voice.renamed([{ id: "1001", name: "lobby" }]);
    }
    late.resolve({ id: "1001", name: "lounge" });
    await late.promise;
    await Promise.resolve();
    expect((await voice.speak()).groupChannel).toBe("lobby");
  });

  it("keeps the target's name when its lookup fails after joining", async () => {
    const voice = await join(`channel:${PARENT}`, { lobby: deny });
    voice.fetchChannel.mockImplementationOnce(voice.fetchChannel.getMockImplementation()!);
    voice.fetchChannel.mockImplementationOnce(voice.fetchChannel.getMockImplementation()!);
    voice.fetchChannel.mockRejectedValue(new Error("Discord is unavailable"));
    expect((await voice.connect()).ok).toBe(true);
    expect(await voice.speak()).toMatchObject({ admitted: true, groupChannel: "lobby" });
  });

  it.each([
    { place: "the voice channel", target: undefined, id: "1001" },
    { place: "the target channel", target: `channel:${PARENT}`, id: PARENT },
    { place: "the parent of the target thread", target: `channel:${THREAD}`, id: PARENT },
  ])("takes the latest name of $place from Discord's events", async ({ target, id }) => {
    const voice = await join(target, { lobby: deny });
    expect((await voice.connect()).ok).toBe(true);
    voice.fetchChannel.mockClear();
    expect((await voice.speak()).groupChannel).toBe("lobby");
    await voice.renamed([{ id, name: "first" }]);
    await voice.renamed([{ id, name: "second" }]);
    await voice.renamed([
      { id: THREAD, name: "title" },
      { id: "9009", name: "other" },
    ]);
    expect((await voice.speak()).groupChannel).toBe("second");
    await voice.reconnected([{ id, name: "third" }]);
    expect((await voice.speak()).groupChannel).toBe("third");
    expect(voice.fetchChannel).not.toHaveBeenCalled();
  });

  it.each([
    { rule: "tools", lobby: deny },
    { rule: "tools by sender", lobby: { toolsBySender: { "*": deny.tools } } },
  ])(
    "asks to try again while a channel name with $rule is unknown, then recovers",
    async ({ lobby }) => {
      const voice = await join(undefined, { lobby });
      voice.names.delete("1001");
      expect((await voice.connect()).ok).toBe(true);
      expect((await voice.speak()).admitted).toBe(false);
      expect(sendMessageDiscord).toHaveBeenCalledExactlyOnceWith(
        "channel:1001",
        expect.stringContaining("I can’t reach Discord right now. Please try again in a moment."),
        expect.anything(),
      );
      voice.names.set("1001", "lobby");
      expect(await voice.speak()).toMatchObject({ admitted: true, groupChannel: "lobby" });
      expect(sendMessageDiscord).toHaveBeenCalledOnce();
    },
  );

  it("leaves a target thread while its parent's name is unknown, then returns", async () => {
    const voice = await join(`channel:${THREAD}`, { lobby: deny });
    voice.unavailable.add(PARENT);
    expect((await voice.connect()).ok).toBe(true);
    expect(await voice.speak()).toMatchObject({ admitted: true, inTarget: false });
    voice.unavailable.clear();
    expect(await voice.speak()).toMatchObject({ inTarget: true, groupChannel: "lobby" });
    expect(sendMessageDiscord).not.toHaveBeenCalled();
  });

  it.each<{
    name: string;
    channels: Record<string, object>;
    joined: string[];
    lookups: number;
  }>([
    { name: "a known name", channels: { lobby: deny }, joined: [], lookups: 0 },
    { name: "a missing name without tool rules", channels: {}, joined: [PARENT], lookups: 0 },
    {
      name: "a missing name with a tool rule",
      channels: { lobby: deny },
      joined: [PARENT],
      lookups: 1,
    },
  ])("asks Discord $lookups time(s) for $name", async ({ channels, joined, lookups }) => {
    const voice = await join(`channel:${THREAD}`, channels);
    joined.forEach((id) => voice.unavailable.add(id));
    expect((await voice.connect()).ok).toBe(true);
    voice.fetchChannel.mockClear();
    await voice.speak();
    expect(voice.fetchChannel).toHaveBeenCalledTimes(lookups);
  });

  it("never uses a thread's title as its channel name", async () => {
    const voice = await join(`channel:${THREAD}`, { topic: deny }, "");
    expect((await voice.connect()).ok).toBe(true);
    expect(await voice.speak()).toMatchObject({ inTarget: false, groupChannel: "lobby" });
  });

  it.each<{ rules: string; channels: Record<string, object> }>([
    { rules: "no rules", channels: {} },
    { rules: "only a wildcard", channels: { "*": deny } },
    { rules: "a rule by the parent's id", channels: { [PARENT]: deny, lobby: deny } },
    { rules: "a rule by the thread's id", channels: { [THREAD]: deny, lobby: deny } },
  ])("keeps going without the parent's name with $rules", async ({ channels }) => {
    const voice = await join(`channel:${THREAD}`, channels);
    voice.unavailable.add(PARENT);
    expect((await voice.connect()).ok).toBe(true);
    expect(await voice.speak()).toMatchObject({ inTarget: true, groupParentId: PARENT });
    expect(sendMessageDiscord).not.toHaveBeenCalled();
  });

  it("stays out of the target without its parent's name when any rule is by name", async () => {
    const voice = await join(`channel:${THREAD}`, { lobby: { requireMention: true } });
    voice.unavailable.add(PARENT);
    expect((await voice.connect()).ok).toBe(true);
    expect(await voice.speak()).toMatchObject({ admitted: true, inTarget: false });
    expect(sendMessageDiscord).not.toHaveBeenCalled();
  });
});
