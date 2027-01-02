import { PassThrough } from "node:stream";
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
    mode?: "bidi" | "agent-proxy";
    timeouts?: Record<string, number>;
    overwrites?: ReturnType<typeof overwrite>[];
    threadType?: number;
    threadMembers?: string[];
    separateAgents?: boolean;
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
      agentId: params.separateAgents ? `agent-${route.peer.id}` : "agent-1",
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
    const cfg = {
      channels: { discord },
      plugins: { enabled: false },
      timeouts: params.timeouts,
    };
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

  it.each([
    { name: "the default wait", timeouts: undefined, wait: 2_000 },
    { name: "a shorter wait", timeouts: { "discord.voice-target-access": 500 }, wait: 500 },
    { name: "a longer wait", timeouts: { "discord.voice-target-access": 4_000 }, wait: 4_000 },
  ])("answers in the voice channel's chat after $name", async ({ timeouts, wait }) => {
    const voice = await join({ timeouts });
    voice.entry.guildName = "Guild";
    const asked = createDeferred<void>();
    voice.client.fetchGuild.mockImplementation(() => {
      asked.resolve();
      return new Promise(() => {});
    });
    h.vi.useFakeTimers();
    try {
      const answered = h.vi.fn();
      const chat = voice.chat(ALICE).finally(answered);
      await asked.promise;
      await h.vi.advanceTimersByTimeAsync(wait - 1);
      expect(answered).not.toHaveBeenCalled();
      await h.vi.advanceTimersByTimeAsync(1);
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

  async function joinRealtime(mode: "bidi" | "agent-proxy" = "bidi") {
    const voice = await join({ mode, channels: { projects: { roles: [ROLE] } } });
    voice.roles.set(ALICE, [ROLE]);
    const lifecycle = voice.entry.realtimeLifecycle;
    if (lifecycle.status !== "active") {
      throw new Error(`expected active realtime, got ${lifecycle.status}`);
    }
    return {
      ...voice,
      bridge: h.lastRealtimeBridge(),
      speak: async () =>
        lifecycle.instance
          .beginSpeakerTurn((await voice.resolve(ALICE))!, ALICE)
          .sendInputAudio(Buffer.alloc(3_840)),
    };
  }

  it("hears a realtime speaker while their chat is being checked", async () => {
    const voice = await joinRealtime();
    voice.entry.guildName = "Guild";
    const guild = await voice.client.fetchGuild("g1");
    const checked = createDeferred<typeof guild>();
    voice.client.fetchGuild.mockReturnValue(checked.promise);
    const { subscribe } = h.getSessionConnection(voice.entry).receiver;
    const stream = new PassThrough({ objectMode: true });
    subscribe.mockReturnValueOnce(stream);
    h.decodeOpusStreamChunksMock.mockImplementation(async (input, callbacks) => {
      for await (const pcm of input) {
        await callbacks.onChunk(pcm, pcm);
      }
    });
    const receiving = h.handleSpeakingStart(voice.manager, voice.entry, ALICE);
    try {
      await h.vi.waitFor(() => expect(subscribe).toHaveBeenCalledOnce());
      stream.end(Buffer.alloc(96_000, 1));
      await h.vi.waitFor(() => expect(stream.readableEnded).toBe(true));
      expect(voice.bridge.session.sendAudio).not.toHaveBeenCalled();
    } finally {
      stream.end();
      checked.resolve(guild);
      await receiving;
    }
    await h.vi.waitFor(() => expect(voice.bridge.session.sendAudio).toHaveBeenCalled());
  });

  it("uses the voice selection of the chat a realtime turn runs in", async () => {
    const voice = await joinRealtime();
    const bindings = h.registerRealtimeVoiceSelectionMock.mock.results.map(({ value }) =>
      h.vi.spyOn(value, "bindRun"),
    );
    await voice.speak();
    voice.roles.delete(ALICE);
    await voice.bridge.bridgeParams.onToolCall?.(
      {
        itemId: "consult",
        callId: "consult",
        name: "openclaw_agent_consult",
        args: { question: "what changed?" },
      },
      voice.bridge.session,
    );
    expect(h.agentCommandMock.mock.calls.map(([turn]) => turn)).toEqual([
      expect.objectContaining({ sessionKey: own }),
    ]);
    expect(bindings.map((binding) => binding.mock.calls.length)).toEqual([0, 1]);
  });

  it("does not control another chat's run after a realtime speaker's chat changes", async () => {
    const voice = await joinRealtime();
    await voice.speak();
    voice.roles.delete(ALICE);
    await voice.bridge.bridgeParams.onToolCall?.(
      {
        itemId: "control",
        callId: "control",
        name: "openclaw_agent_control",
        args: { text: "cancel that", mode: "cancel" },
      },
      voice.bridge.session,
    );
    expect(h.controlRealtimeVoiceAgentRunMock).not.toHaveBeenCalled();
    expect(voice.bridge.session.submitToolResult).toHaveBeenCalledWith("control", {
      error: expect.stringContaining("another chat"),
    });
  });

  it("answers a spoken control request after the speaker's chat changes", async () => {
    const voice = await joinRealtime("agent-proxy");
    await voice.speak();
    voice.roles.delete(ALICE);
    voice.bridge.bridgeParams.onTranscript?.("user", "cancel", true);
    await h.vi.waitFor(() =>
      expect(h.agentCommandMock.mock.calls.map(([turn]) => turn)).toEqual([
        expect.objectContaining({ sessionKey: own }),
      ]),
    );
    expect(h.controlRealtimeVoiceAgentRunMock).not.toHaveBeenCalled();
  });

  it("asks to try again when a short control request meets a changed chat", async () => {
    const voice = await joinRealtime("agent-proxy");
    await voice.speak();
    voice.roles.delete(ALICE);
    voice.bridge.bridgeParams.onTranscript?.("user", "cancel that", true);
    await h.vi.waitFor(() => h.expectUserMessageIncludes("Please try again."));
    expect(h.controlRealtimeVoiceAgentRunMock).not.toHaveBeenCalled();
    expect(h.agentCommandMock).not.toHaveBeenCalled();
  });

  async function joinAgents(separateAgents = true) {
    h.resolveRealtimeVoiceAgentContextInstructionsMock.mockImplementation(
      async ({ agentId }) => `Files of ${agentId}.`,
    );
    h.resolveConfiguredRealtimeVoiceProviderMock.mockImplementation((params) => ({
      provider: { id: "openai" },
      capabilities: { supportsActivationNameGating: true, voices: ["marin", "cedar"] },
      providerConfig: {
        model: "gpt-realtime-2.1",
        voice: "marin",
        ...params?.providerConfigOverrides,
      },
    }));
    h.createRealtimeVoiceBridgeSessionMock.mockImplementation(() => h.createRealtimeSessionMock());
    const voice = await join({
      mode: "bidi",
      channels: { projects: { roles: [ROLE] } },
      separateAgents,
    });
    voice.roles.set(ALICE, [ROLE]);
    const lifecycle = voice.entry.realtimeLifecycle;
    if (lifecycle.status !== "active") {
      throw new Error(`expected active realtime, got ${lifecycle.status}`);
    }
    const bridges = h.createRealtimeVoiceBridgeSessionMock.mock;
    const agentAt = (index: number) =>
      /Files of (\S+)\./.exec(h.realtimeBridgeAt(index).bridgeParams.instructions ?? "")?.[1];
    return {
      ...voice,
      connections: () => bridges.calls.map((_call, index) => agentAt(index)),
      hear: async (userId: string) => {
        bridges.results.forEach(({ value }) => value.sendAudio.mockClear());
        const turn = lifecycle.instance.beginSpeakerTurn((await voice.resolve(userId))!, userId);
        turn.sendInputAudio(Buffer.alloc(3840));
        turn.close();
        return bridges.results.flatMap(({ value }, index) =>
          value.sendAudio.mock.calls.length > 0 ? [agentAt(index)] : [],
        );
      },
    };
  }
  const targetAgent = `agent-${TARGET}`;
  const ownAgent = "agent-1001";

  it.each([
    { name: "an allowed speaker", order: [ALICE], connections: [targetAgent] },
    { name: "another speaker", order: [BOB], connections: [targetAgent, ownAgent] },
    {
      name: "an allowed speaker first",
      order: [ALICE, BOB, ALICE, BOB],
      connections: [targetAgent, ownAgent],
    },
    {
      name: "another speaker first",
      order: [BOB, ALICE, BOB, ALICE],
      connections: [targetAgent, ownAgent, targetAgent],
    },
  ])("uses the files of each realtime speaker's agent with $name", async (row) => {
    const voice = await joinAgents();
    for (const userId of row.order) {
      expect(await voice.hear(userId)).toEqual([userId === ALICE ? targetAgent : ownAgent]);
    }
    expect(voice.connections()).toEqual(row.connections);
  });

  it("changes a realtime speaker's files with their chat", async () => {
    const voice = await joinAgents();
    expect(await voice.hear(ALICE)).toEqual([targetAgent]);
    voice.roles.delete(ALICE);
    expect(await voice.hear(ALICE)).toEqual([ownAgent]);
    voice.roles.set(ALICE, [ROLE]);
    expect(await voice.hear(ALICE)).toEqual([targetAgent]);
  });

  it("closes the prepared realtime connection when the first speaker can't use it", async () => {
    const voice = await joinAgents();
    await voice.hear(BOB);
    expect(h.realtimeBridgeAt(0).session.close).toHaveBeenCalledOnce();
  });

  it("keeps each realtime speaker's files when the voice changes", async () => {
    const voice = await joinAgents();
    await voice.hear(BOB);
    await voice.hear(ALICE);
    const [selection] = h.registerRealtimeVoiceSelectionMock.mock.calls[0]!;
    const before = voice.connections().length;
    await selection.changeVoice("cedar", { assertCurrent: () => {} });
    expect(voice.connections().slice(before)).toEqual([ownAgent, targetAgent]);
    expect(await voice.hear(BOB)).toEqual([ownAgent]);
    expect(await voice.hear(ALICE)).toEqual([targetAgent]);
  });

  it("uses the prepared realtime connection for everyone with one agent", async () => {
    const voice = await joinAgents(false);
    expect(await voice.hear(BOB)).toEqual(["agent-1"]);
    expect(voice.connections()).toEqual(["agent-1"]);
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
