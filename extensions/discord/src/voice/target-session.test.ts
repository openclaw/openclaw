import { PermissionFlagsBits as P } from "discord-api-types/v10";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createTestPluginServiceScheduler } from "openclaw/plugin-sdk/plugin-test-api";
import { onTestFinished } from "vitest";
import { createDiscordLivePolicyReader } from "../monitor/live-policy.js";
import { defineDiscordVoiceTests } from "./voice-test-harness.test-support.js";

defineDiscordVoiceTests((h) => {
  const { expect, it } = h;
  const TARGET = "200200200200200200";
  const THREAD = "300300300300300300";
  const ALICE = "100000000000000011";
  const BOB = "100000000000000022";
  const ROLE = "400400400400400400";
  const listed = { users: [ALICE] };
  const readable = P.ViewChannel | P.ReadMessageHistory;
  const overwrite = (id: string, allow: bigint, deny = 0n) => ({
    id,
    type: 0,
    allow: String(allow),
    deny: String(deny),
  });
  const privateTo = (id: string) => [overwrite("g1", 0n, readable), overwrite(id, readable)];

  async function join(params: {
    target?: string;
    channels?: Record<string, object>;
    guilds?: Record<string, object>;
    discord?: object;
    targetGuild?: string;
    mode?: "bidi";
    overwrites?: ReturnType<typeof overwrite>[];
    threadType?: number;
    threadMembers?: string[];
  }) {
    const unavailable = new Set<string>();
    const roles = new Map<string, string[]>();
    const access = { overwrites: params.overwrites ?? [] };
    const client = Object.assign(h.createClient(), {
      fetchThreadMember: async (_threadId: string, userId: string) => {
        if (!params.threadMembers?.includes(userId)) {
          throw new Error("Unknown Member");
        }
        return { user_id: userId };
      },
    });
    client.fetchChannel.mockImplementation(async (id) => {
      if (unavailable.has(id)) {
        throw new Error("Discord is unavailable");
      }
      return {
        id,
        guildId: id === "1001" ? "g1" : (params.targetGuild ?? "g1"),
        ...(id === THREAD
          ? {
              type: params.threadType ?? h.ChannelType.PublicThread,
              name: "topic",
              parentId: TARGET,
            }
          : id === TARGET
            ? {
                type: h.ChannelType.GuildText,
                name: "projects",
                permission_overwrites: access.overwrites,
              }
            : { type: h.ChannelType.GuildVoice, name: "lounge" }),
      } as never;
    });
    client.fetchMember.mockImplementation(async (_guildId: string, userId: string) => {
      if (unavailable.has(userId)) {
        throw new Error("Discord is unavailable");
      }
      return { user: { id: userId, username: userId }, roles: roles.get(userId) ?? [] };
    });
    h.resolveAgentRouteMock.mockImplementation(((route: {
      peer: { kind: string; id: string };
    }) => ({
      agentId: "agent-1",
      sessionKey: `discord:${route.peer.kind}:${route.peer.id}`,
    })) as never);
    const target = params.target ?? `channel:${TARGET}`;
    const guilds = params.guilds ?? { g1: { channels: { "*": {}, ...params.channels } } };
    const discord = h.makeVoiceConfig(
      {
        mode: params.mode ?? "stt-tts",
        ...(target === "none" ? {} : { agentSession: { mode: "target", target } }),
      },
      { groupPolicy: "open", allowFrom: ["*"], guilds, ...params.discord },
    );
    const cfg = { channels: { discord }, plugins: { enabled: false } };
    const manager = new h.managerModule.DiscordVoiceManager({
      scheduler: createTestPluginServiceScheduler(),
      client: client as never,
      readConfig: () => cfg,
      discordConfig: discord,
      accountId: "default",
      runtime: h.createRuntime(),
      readPolicy: createDiscordLivePolicyReader({
        cfg,
        readConfig: () => cfg,
        accountId: "default",
        discordConfig: discord,
        resolvedAllowlist: {
          guildEntries: discord.guilds,
          allowFrom: discord.allowFrom?.map(String),
        },
      }),
    });
    onTestFinished(() => manager.destroy());
    expect((await manager.join({ guildId: "g1", channelId: "1001" })).ok).toBe(true);
    const entry = h.getSessionEntry(manager);
    const resolve = (userId: string) =>
      manager["receive"].resolveDiscordVoiceIngressContext(entry, userId);
    return {
      access,
      client,
      manager,
      roles,
      unavailable,
      entry,
      resolve,
      chat: async (userId: string) => (await resolve(userId))?.session.route.sessionKey,
    };
  }
  const own = "discord:channel:1001";
  const shared = `discord:channel:${TARGET}`;

  it("runs each speaker's turn in a chat they may write in", async () => {
    const voice = await join({ channels: { projects: listed } });
    const { runDiscordVoiceAgentTurn } = await import("./ingress.js");
    for (const userId of [ALICE, BOB, ALICE]) {
      await runDiscordVoiceAgentTurn({
        entry: voice.entry,
        accountId: "default",
        userId,
        message: "hello",
        discordConfig: {},
        runtime: h.createRuntime(),
        context: (await voice.resolve(userId))!,
      });
    }
    const turns = h.agentCommandMock.mock.calls.map(
      ([turn]) => turn as { sessionKey: string; runContext: { groupId: string; senderId: string } },
    );
    expect(
      turns.map(({ sessionKey, runContext }) => [
        runContext.senderId,
        sessionKey,
        runContext.groupId,
      ]),
    ).toEqual([
      [ALICE, shared, TARGET],
      [BOB, own, "1001"],
      [ALICE, shared, TARGET],
    ]);
  });

  it.each<{ rule: string; channels: Record<string, object>; alice: string; bob: string }>([
    { rule: "no list", channels: {}, alice: shared, bob: shared },
    { rule: "a list by name", channels: { projects: listed }, alice: shared, bob: own },
    { rule: "a list by id", channels: { [TARGET]: listed }, alice: shared, bob: own },
    { rule: "a role", channels: { projects: { roles: [ROLE] } }, alice: shared, bob: own },
    {
      rule: "a disabled channel without a list",
      channels: { projects: { enabled: false } },
      alice: shared,
      bob: shared,
    },
    {
      rule: "a disabled channel with a list",
      channels: { projects: { ...listed, enabled: false } },
      alice: shared,
      bob: own,
    },
  ])("chooses the chat with $rule", async ({ channels, alice, bob }) => {
    const voice = await join({ channels });
    voice.roles.set(ALICE, [ROLE]);
    expect([await voice.chat(ALICE), await voice.chat(BOB)]).toEqual([alice, bob]);
  });

  it("applies the parent channel's list to a thread", async () => {
    const voice = await join({ target: `channel:${THREAD}`, channels: { projects: listed } });
    expect([await voice.chat(ALICE), await voice.chat(BOB)]).toEqual([
      `discord:channel:${THREAD}`,
      own,
    ]);
  });

  it("applies the list of the target's own server", async () => {
    const voice = await join({
      targetGuild: "g2",
      guilds: { g1: { channels: { "*": {} } }, g2: { users: [ALICE] } },
    });
    expect([await voice.chat(ALICE), await voice.chat(BOB)]).toEqual([shared, own]);
  });

  it("keeps a target that is missing from the channel list available to its people", async () => {
    const voice = await join({
      guilds: { g1: { channels: { lounge: {} } } },
      discord: { groupPolicy: "allowlist" },
    });
    expect([await voice.chat(ALICE), await voice.chat(BOB)]).toEqual([shared, shared]);
  });

  it("follows a role that is removed during the call", async () => {
    const voice = await join({ channels: { projects: { roles: [ROLE] } } });
    voice.roles.set(ALICE, [ROLE]);
    expect(await voice.chat(ALICE)).toBe(shared);
    voice.roles.delete(ALICE);
    expect(await voice.chat(ALICE)).toBe(own);
  });

  function startClock() {
    h.vi.useFakeTimers({ toFake: ["performance"] });
    onTestFinished(() => {
      h.vi.useRealTimers();
    });
  }

  it("uses the voice channel's chat while the target's name is unknown", async () => {
    startClock();
    const voice = await join({ channels: { projects: listed } });
    voice.entry.agentSessionContext.groupChannel = undefined;
    voice.unavailable.add(TARGET);
    expect(await voice.chat(ALICE)).toBe(own);
    voice.unavailable.clear();
    h.vi.advanceTimersByTime(10_000);
    expect(await voice.chat(ALICE)).toBe(shared);
  });

  it("keeps both chats' current names", async () => {
    const voice = await join({ channels: { projects: listed, reports: { users: [BOB] } } });
    const { DiscordVoiceRenameListener } = h.listenersModule;
    await new DiscordVoiceRenameListener(voice.manager).handle({ id: TARGET, name: "reports" });
    await new DiscordVoiceRenameListener(voice.manager).handle({ id: "1001", name: "stage" });
    expect((await voice.resolve(BOB))?.session.agentSessionContext.groupChannel).toBe("reports");
    expect((await voice.resolve(ALICE))?.session.agentSessionContext.groupChannel).toBe("stage");
  });

  it.each([
    { dm: {}, alice: "discord:direct:" + ALICE },
    { dm: { dmPolicy: "disabled" }, alice: own },
    { dm: { dm: { enabled: false } }, alice: own },
    { dm: { dmPolicy: "allowlist", allowFrom: [BOB] }, alice: own },
  ])("opens a direct message target only for its person with $dm", async ({ dm, alice }) => {
    const voice = await join({
      target: `user:${ALICE}`,
      guilds: { g1: { users: [ALICE, BOB], channels: { "*": {} } } },
      discord: { dmPolicy: "open", ...dm },
    });
    expect([await voice.chat(ALICE), await voice.chat(BOB)]).toEqual([alice, own]);
  });

  it.each<{
    name: string;
    overwrites: ReturnType<typeof overwrite>[];
    channels?: Record<string, object>;
    alice: string;
    bob: string;
  }>([
    { name: "a private channel", overwrites: privateTo(ROLE), alice: shared, bob: own },
    {
      name: "a channel only the bot writes in",
      overwrites: [overwrite("g1", 0n, P.SendMessages)],
      alice: shared,
      bob: shared,
    },
    {
      name: "hidden history",
      overwrites: [overwrite("g1", 0n, P.ReadMessageHistory), overwrite(ROLE, readable)],
      alice: shared,
      bob: own,
    },
    {
      name: "a list that excludes someone who can read",
      overwrites: [],
      channels: { projects: { users: [BOB] } },
      alice: own,
      bob: shared,
    },
    {
      name: "a list that includes someone who can't read",
      overwrites: privateTo(ROLE),
      channels: { projects: { users: [BOB] } },
      alice: own,
      bob: own,
    },
  ])("follows Discord's access with $name", async ({ overwrites, channels, alice, bob }) => {
    const voice = await join({ overwrites, channels });
    voice.roles.set(ALICE, [ROLE]);
    expect([await voice.chat(ALICE), await voice.chat(BOB)]).toEqual([alice, bob]);
  });

  it("lets the server owner and administrators use a private target", async () => {
    const voice = await join({ overwrites: [overwrite("g1", 0n, readable)] });
    voice.roles.set(ALICE, [ROLE]);
    voice.client.fetchGuild.mockResolvedValue({
      id: "g1",
      name: "Guild",
      rawData: {
        id: "g1",
        owner_id: BOB,
        roles: [
          { id: "g1", permissions: String(readable) },
          { id: ROLE, permissions: String(P.Administrator) },
        ],
      },
    });
    expect([await voice.chat(ALICE), await voice.chat(BOB)]).toEqual([shared, shared]);
  });

  it.each([
    { name: "a member", threadMembers: [ALICE], overwrites: [], alice: true },
    {
      name: "a member without the parent channel",
      threadMembers: [ALICE],
      overwrites: privateTo(ROLE),
      alice: false,
    },
    {
      name: "Manage Threads",
      threadMembers: [],
      overwrites: [overwrite(ALICE, P.ManageThreads)],
      alice: true,
    },
  ])("opens a private thread for $name", async ({ threadMembers, overwrites, alice }) => {
    const voice = await join({
      target: `channel:${THREAD}`,
      threadType: h.ChannelType.PrivateThread,
      threadMembers,
      overwrites,
    });
    expect([await voice.chat(ALICE), await voice.chat(BOB)]).toEqual([
      alice ? `discord:channel:${THREAD}` : own,
      own,
    ]);
  });

  it("follows access that is removed and restored during the call", async () => {
    const voice = await join({ overwrites: privateTo(ROLE) });
    voice.roles.set(ALICE, [ROLE]);
    expect(await voice.chat(ALICE)).toBe(shared);
    voice.access.overwrites = [overwrite("g1", 0n, readable)];
    expect(await voice.chat(ALICE)).toBe(own);
    voice.access.overwrites = privateTo(ROLE);
    expect(await voice.chat(ALICE)).toBe(shared);
  });

  it("asks once for a speaker whose access can't be checked and tries again later", async () => {
    startClock();
    const voice = await join({});
    voice.entry.guildName = "Guild";
    voice.client.fetchGuild.mockClear();
    voice.client.fetchGuild.mockRejectedValueOnce(new Error("Discord is unavailable"));
    for (let check = 0; check < 3; check += 1) {
      expect(await voice.chat(ALICE)).toBe(own);
    }
    expect(voice.client.fetchGuild).toHaveBeenCalledOnce();
    expect(await voice.chat(BOB)).toBe(shared);
    h.vi.advanceTimersByTime(10_000);
    expect(await voice.chat(ALICE)).toBe(shared);
  });

  it("answers in the voice channel's chat while access can't be checked", async () => {
    const voice = await join({});
    voice.entry.guildName = "Guild";
    const asked = createDeferred<void>();
    voice.client.fetchGuild.mockImplementation(() => {
      asked.resolve();
      return new Promise(() => {});
    });
    h.vi.useFakeTimers();
    try {
      const chat = voice.chat(ALICE);
      await asked.promise;
      await h.vi.advanceTimersByTimeAsync(2_000);
      expect(await chat).toBe(own);
    } finally {
      h.vi.useRealTimers();
    }
  });

  it("registers voice selection for both chats", async () => {
    const voice = await join({ mode: "bidi", channels: { projects: listed } });
    expect(
      h.registerRealtimeVoiceSelectionMock.mock.calls.map(([owner]) => owner.sessionKey),
    ).toEqual([shared, own]);
    const unregister = h.registerRealtimeVoiceSelectionMock.mock.results.map(({ value }) =>
      h.vi.spyOn(value, "unregister"),
    );
    await voice.manager.leave({ guildId: "g1" });
    unregister.forEach((spy) => expect(spy).toHaveBeenCalledOnce());
  });

  it("reconnects a realtime speaker whose chat changes", async () => {
    const voice = await join({ mode: "bidi", channels: { projects: { roles: [ROLE] } } });
    const lifecycle = voice.entry.realtimeLifecycle;
    if (lifecycle.status !== "active") {
      throw new Error(`expected active realtime, got ${lifecycle.status}`);
    }
    const connections = () => h.createRealtimeVoiceBridgeSessionMock.mock.calls.length;
    const speak = async () => {
      const context = (await voice.resolve(ALICE))!;
      lifecycle.instance.beginSpeakerTurn(context, ALICE).close();
      return [context.session.route.sessionKey, connections()];
    };
    voice.roles.set(ALICE, [ROLE]);
    expect(await speak()).toEqual([shared, 1]);
    const first = h.lastRealtimeBridge();
    expect(await speak()).toEqual([shared, 1]);
    expect(first.session.close).not.toHaveBeenCalled();
    voice.roles.delete(ALICE);
    expect(await speak()).toEqual([own, 2]);
    expect(first.session.close).toHaveBeenCalledOnce();
    const second = h.lastRealtimeBridge();
    voice.roles.set(ALICE, [ROLE]);
    expect(await speak()).toEqual([shared, 3]);
    expect(second.session.close).toHaveBeenCalledOnce();
  });

  it("does not need a channel name for a direct message target", async () => {
    const voice = await join({
      target: `user:${ALICE}`,
      channels: { lounge: { users: ["*"], tools: { deny: ["exec"] } } },
      discord: { dmPolicy: "open" },
    });
    voice.unavailable.add("1001");
    voice.client.fetchChannel.mockClear();
    expect(await voice.chat(ALICE)).toBe(`discord:direct:${ALICE}`);
    expect(voice.client.fetchChannel).not.toHaveBeenCalled();
  });

  it("controls only the run in the speaker's own chat", async () => {
    const voice = await join({ channels: { projects: listed } });
    const { maybeControlDiscordVoiceAgentRun } = await import("./agent-control.js");
    for (const userId of [ALICE, BOB]) {
      await maybeControlDiscordVoiceAgentRun({
        entry: voice.entry,
        accountId: "default",
        userId,
        text: "cancel that",
        context: (await voice.resolve(userId))!,
        isCurrent: () => true,
      });
    }
    expect(
      h.controlRealtimeVoiceAgentRunMock.mock.calls.map(([control]) => control.sessionKey),
    ).toEqual([shared, own]);
  });

  it("keeps one chat for everyone without a target", async () => {
    const voice = await join({ target: "none", channels: { projects: listed } });
    expect([await voice.chat(ALICE), await voice.chat(BOB)]).toEqual([own, own]);
  });
});
