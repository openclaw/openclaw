import type { PluginRuntime } from "openclaw/plugin-sdk/channel-core";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createDiscordRecordingFixture } from "./transcripts-recording.test-support.js";
import { defineDiscordVoiceTests } from "./voice-test-harness.test-support.js";

const OWNER = "100000000000000001";
const unavailable = {
  text: undefined,
  decision: {
    capability: "audio",
    outcome: "skipped",
    attachments: [{ attachmentIndex: 0, attempts: [] }],
    attachmentDispositions: { 0: { kind: "no-model" } },
    attachmentProcessing: { 0: "omitted" },
  },
} satisfies Awaited<ReturnType<PluginRuntime["mediaUnderstanding"]["transcribeAudioFile"]>>;

defineDiscordVoiceTests((harness) => {
  const {
    expect,
    it,
    vi,
    startTranscripts,
    stopTranscripts,
    transcribeAudioFileMock,
    lastRealtimeBridgeParams,
    resolveConfiguredRealtimeVoiceProviderMock,
    registerRealtimeVoiceSelectionMock,
    agentCommandMock,
    lastRealtimeBridge,
    sentUserMessages,
  } = harness;
  const fixture = createDiscordRecordingFixture(harness);

  async function askWithPendingBatch(requireWakeName = true) {
    const f = await fixture("agent-proxy", false, {}, false, requireWakeName);
    const batch = createDeferred<void>();
    transcribeAudioFileMock.mockImplementation(async () => {
      await batch.promise;
      return { text: "When is the review?" };
    });
    await startTranscripts(f.manager, f.sink);
    const receiving = f.begin(OWNER);
    f.streams.get(OWNER)!.end(Buffer.alloc(96_000, 1));
    await receiving;
    await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledOnce());
    const provider = lastRealtimeBridgeParams();
    const rows = () =>
      f.sink.mock.calls.map(([utterance]) => [utterance.speaker?.label, utterance.text]);
    return { f, batch, provider, rows };
  }

  it.each([true, false])(
    "keeps a final after audio ends when reset precedes batch completion: %s",
    async (early) => {
      const { f, batch, provider, rows } = await askWithPendingBatch();
      const reset = () =>
        provider.onEvent?.({ direction: "client", type: "session.continuity.reset" });
      try {
        provider.onTranscript?.("assistant", "Thursday at two.", true);
        if (early) {
          reset();
        }
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        expect(rows()).toEqual([]);
      } finally {
        batch.resolve();
        await f.entry.processingQueue;
      }
      if (!early) {
        reset();
      }
      await stopTranscripts();
      expect(rows()).toEqual([
        ["Owner", "When is the review?"],
        ["Assistant", "Thursday at two."],
      ]);
    },
  );

  const controlText = "Cancelled the active OpenClaw run.";
  it.each(["duplicate", "mixed", "cancelled", "timeout"] as const)(
    "defers only a possible xAI repeat: %s",
    async (outcome) => {
      resolveConfiguredRealtimeVoiceProviderMock.mockReturnValue({
        provider: { id: "xai" },
        capabilities: { supportsActivationNameGating: false },
        providerConfig: { model: "fixture" },
      });
      harness.controlRealtimeVoiceAgentRunMock.mockResolvedValueOnce({
        ok: true,
        mode: "cancel",
        sessionKey: "discord:g1:c1",
        sessionId: "embedded-active",
        active: true,
        queued: false,
        target: "embedded_run",
        message: controlText,
        speak: true,
        show: true,
        suppress: false,
      });
      const { f, batch, provider, rows } = await askWithPendingBatch(false);
      batch.resolve();
      await f.entry.processingQueue;
      await harness.emitFinalRealtimeUserTranscript(provider, "cancel");
      await vi.waitFor(() => expect(harness.controlRealtimeVoiceAgentRunMock).toHaveBeenCalled());
      const before = harness.realtimeSessionMock.handleBargeIn.mock.calls.length;
      provider.onTranscript?.("assistant", controlText, true);
      provider.onResponseDone?.({ status: "completed" });
      provider.onEvent?.({ direction: "server", type: "response.created" });
      const player = harness.getLastAudioPlayer();
      const plays = player.play.mock.calls.length;
      provider.audioSink.sendAudio(Buffer.alloc(96000, 1));
      if (outcome === "timeout") {
        await vi.waitFor(() => expect(player.play.mock.calls.length).toBeGreaterThan(plays));
      } else {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 40);
        });
        expect(player.play.mock.calls.length).toBe(plays);
      }
      if (outcome !== "cancelled") {
        provider.onTranscript?.(
          "assistant",
          outcome === "mixed" ? controlText + " Thursday at two." : controlText,
          true,
        );
      }
      provider.onResponseDone?.({ status: outcome === "cancelled" ? "cancelled" : "completed" });
      if (outcome === "mixed") {
        await vi.waitFor(() => expect(player.play.mock.calls.length).toBeGreaterThan(plays));
      } else if (outcome !== "timeout") {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 240);
        });
        expect(player.play.mock.calls.length).toBe(plays);
      }
      expect(harness.realtimeSessionMock.handleBargeIn).toHaveBeenCalledTimes(
        before + (outcome === "duplicate" || outcome === "timeout" ? 1 : 0),
      );
      await stopTranscripts();
      expect(
        rows()
          .filter(([who]) => who === "Assistant")
          .map(([, text]) => text),
      ).toEqual(
        outcome === "mixed" ? [controlText, controlText + " Thursday at two."] : [controlText],
      );
    },
  );
  it.each([
    `Thursday at two. ${controlText}`,
    `${controlText} Thursday at two.`,
    `Thursday at two. ${controlText} See you.`,
    `I heard ${controlText} earlier.`,
  ])("keeps mixed speech without interrupting the response: %s", async (confirmed) => {
    harness.controlRealtimeVoiceAgentRunMock.mockResolvedValueOnce({
      ok: true,
      mode: "cancel",
      sessionKey: "discord:g1:c1",
      sessionId: "embedded-active",
      active: true,
      queued: false,
      target: "embedded_run",
      message: controlText,
      speak: true,
      show: true,
      suppress: false,
    });
    const { f, batch, provider, rows } = await askWithPendingBatch(false);
    batch.resolve();
    await f.entry.processingQueue;
    await harness.emitFinalRealtimeUserTranscript(provider, "cancel");
    await vi.waitFor(() => expect(harness.controlRealtimeVoiceAgentRunMock).toHaveBeenCalled());
    const before = harness.realtimeSessionMock.handleBargeIn.mock.calls.length;
    provider.onTranscript?.("assistant", controlText, true);
    provider.onResponseDone?.({ status: "completed" });
    provider.onEvent?.({ direction: "server", type: "response.created" });
    const player = harness.getLastAudioPlayer();
    const plays = player.play.mock.calls.length;
    provider.audioSink.sendAudio(Buffer.alloc(96000, 1));
    await vi.waitFor(() => expect(player.play.mock.calls.length).toBeGreaterThan(plays));
    provider.onTranscript?.("assistant", controlText, false);
    expect(harness.realtimeSessionMock.handleBargeIn).toHaveBeenCalledTimes(before);
    provider.onTranscript?.("assistant", confirmed, true);
    await stopTranscripts();
    expect(harness.realtimeSessionMock.handleBargeIn).toHaveBeenCalledTimes(before);
    expect(
      rows()
        .filter(([who]) => who === "Assistant")
        .map(([, words]) => words),
    ).toEqual([controlText, confirmed]);
  });

  it("records a final assistant reply once, after the question it follows", async () => {
    const { f, batch, provider, rows } = await askWithPendingBatch();
    provider.onTranscript?.("assistant", "Thursday", false);
    provider.onTranscript?.("assistant", "Thursday at two.", true);
    batch.resolve();
    await f.entry.processingQueue;
    await vi.waitFor(() =>
      expect(rows()).toEqual([
        ["Owner", "When is the review?"],
        ["Assistant", "Thursday at two."],
      ]),
    );
    expect(f.sink).toHaveBeenLastCalledWith(
      expect.objectContaining({
        final: true,
        sessionId: "notes-1",
        speaker: { id: "assistant", label: "Assistant" },
        startedAt: expect.any(String),
      }),
    );
  });

  it("finishes Stop while conversation audio continues on the same open microphone", async () => {
    const f = await fixture();
    await startTranscripts(f.manager, f.sink);
    const receiving = f.begin(OWNER);
    await vi.waitFor(() => expect(f.streams.has(OWNER)).toBe(true));
    const stream = f.streams.get(OWNER)!;
    stream.write(Buffer.alloc(96000, 1));
    await vi.waitFor(() => expect(harness.realtimeSessionMock.sendAudio).toHaveBeenCalled());
    const provider = lastRealtimeBridgeParams();
    provider.onTranscript?.("assistant", "Before stop", true);
    const done = vi.fn();
    const stopping = Promise.resolve(stopTranscripts()).then(done);
    try {
      const calls = harness.realtimeSessionMock.sendAudio.mock.calls.length;
      stream.write(Buffer.alloc(96000, 2));
      await vi.waitFor(() =>
        expect(harness.realtimeSessionMock.sendAudio.mock.calls.length).toBeGreaterThan(calls),
      );
      await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
      expect(stream.writableEnded).toBe(false);
      provider.onTranscript?.("assistant", "After stop", true);
      expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual(["Before stop"]);
    } finally {
      stream.end();
      await receiving;
      await stopping;
    }
    expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual(["Before stop"]);
  });

  it.each([false, true])(
    "keeps the participant final at Stop with batch disabled (reply: %s)",
    async (withReply) => {
      const f = await fixture("agent-proxy", false, {
        tools: { media: { audio: { enabled: false } } },
      });
      await startTranscripts(f.manager, f.sink);
      const receiving = f.begin(OWNER);
      await vi.waitFor(() => expect(f.streams.has(OWNER)).toBe(true));
      const stream = f.streams.get(OWNER)!;
      try {
        stream.write(Buffer.alloc(96000, 1));
        await vi.waitFor(() => expect(harness.realtimeSessionMock.sendAudio).toHaveBeenCalled());
        const provider = lastRealtimeBridgeParams();
        provider.onTranscript?.("user", "Question?", true);
        if (withReply) {
          provider.onTranscript?.("assistant", "Answer.", true);
        }
        await stopTranscripts();
        expect(stream.writableEnded).toBe(false);
        provider.onTranscript?.("user", "After stop", true);
      } finally {
        stream.end();
        await receiving;
      }
      expect(f.sink.mock.calls.map(([u]) => u.text)).toEqual(
        withReply ? ["Question?", "Answer."] : ["Question?"],
      );
      expect(transcribeAudioFileMock).not.toHaveBeenCalled();
    },
  );

  it("uses a fresh speaker recording after Stop without leaving the room", async () => {
    const { f, batch, provider, rows } = await askWithPendingBatch();
    provider.onTranscript?.("assistant", "First answer", true);
    const stopped = stopTranscripts();
    await stopped;
    batch.resolve();
    await f.entry.processingQueue;
    expect(rows()).toEqual([["Assistant", "First answer"]]);
    const next = vi.fn();
    await startTranscripts(f.manager, next, "notes-2");
    const hold = createDeferred<void>();
    transcribeAudioFileMock.mockImplementation(async () => {
      await hold.promise;
      return { text: "New question" };
    });
    const before = f.streams.get(OWNER);
    const pending = f.begin(OWNER);
    await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(before));
    f.streams.get(OWNER)!.end(Buffer.alloc(96000, 2));
    await pending;
    try {
      await vi.waitFor(() => expect(transcribeAudioFileMock).toHaveBeenCalledTimes(2));
      const current = lastRealtimeBridgeParams();
      expect(current).not.toBe(provider);
      expect(current.onIncompleteTranscript).toBeTypeOf("function");
      provider.onTranscript?.("assistant", "Stale answer", true);
      current.onTranscript?.("assistant", "Second answer", true);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(next).not.toHaveBeenCalled();
    } finally {
      hold.resolve();
      await f.entry.processingQueue;
    }
    await vi.waitFor(() =>
      expect(next.mock.calls.map(([u]) => u.text)).toEqual(["New question", "Second answer"]),
    );
    await stopTranscripts();
    expect(rows()).toEqual([["Assistant", "First answer"]]);
  });

  it("leaves out an incomplete final and records the next reply once", async () => {
    const { f, batch, provider, rows } = await askWithPendingBatch();
    provider.onTranscript?.("assistant", "Thursday", false);
    provider.onIncompleteTranscript?.("Thursday");
    provider.onTranscript?.("assistant", "In the main room.", true);
    batch.resolve();
    await f.entry.processingQueue;
    lastRealtimeBridge().session.close.mockImplementationOnce(async () => {
      provider.onIncompleteTranscript?.("Bring the");
    });
    await f.manager.leave({ guildId: "g1" });
    await vi.waitFor(() =>
      expect(rows()).toEqual([
        ["Owner", "When is the review?"],
        ["Assistant", "In the main room."],
      ]),
    );
  });

  it.each(["stop", "leave", "vc leave"] as const)(
    "saves a received reply on %s without waiting for batch transcription",
    async (action) => {
      const { f, batch, provider, rows } = await askWithPendingBatch();
      const stored = createDeferred<void>();
      f.sink.mockImplementation(() => stored.promise);
      try {
        provider.onTranscript?.("assistant", "Thursday at two.", true);
        const finished = vi.fn();
        const ending = Promise.resolve(
          action === "stop"
            ? stopTranscripts()
            : action === "leave"
              ? f.entry.stop()
              : f.manager.leave({ guildId: "g1" }),
        ).then(finished);
        await vi.waitFor(() => expect(rows()).toEqual([["Assistant", "Thursday at two."]]));
        expect(finished).not.toHaveBeenCalled();
        stored.resolve();
        await ending;
        provider.onTranscript?.("assistant", "After the end.", true);
        await Promise.resolve();
        expect(rows()).toEqual([["Assistant", "Thursday at two."]]);
      } finally {
        stored.resolve();
        batch.resolve();
      }
    },
  );

  it("waits for a reply that leaving is still saving when recording stops", async () => {
    const { f, batch, provider, rows } = await askWithPendingBatch();
    const stored = createDeferred<void>();
    f.sink.mockImplementation(() => stored.promise);
    try {
      provider.onTranscript?.("assistant", "Thursday at two.", true);
      provider.onTranscript?.("assistant", "In the main room.", true);
      const left = f.entry.stop();
      const stopped = stopTranscripts();
      stored.resolve();
      await Promise.all([left, stopped]);
      expect(rows()).toEqual([
        ["Assistant", "Thursday at two."],
        ["Assistant", "In the main room."],
      ]);
    } finally {
      stored.resolve();
      batch.resolve();
    }
  });

  it("stops recording other speakers while a received reply is still being saved", async () => {
    const { f, batch, provider, rows } = await askWithPendingBatch();
    const stored = createDeferred<void>();
    f.sink.mockImplementation(() => stored.promise);
    try {
      provider.onTranscript?.("assistant", "Thursday at two.", true);
      const stopped = stopTranscripts();
      await vi.waitFor(() => expect(rows()).toHaveLength(1));
      const ignored = f.begin("guest");
      expect(f.streams.has("guest")).toBe(false);
      await ignored;
      stored.resolve();
      await stopped;
      expect(rows()).toEqual([["Assistant", "Thursday at two."]]);
    } finally {
      stored.resolve();
      batch.resolve();
    }
  });

  it("writes a reply after questions that are already waiting to be saved", async () => {
    const f = await fixture();
    transcribeAudioFileMock.mockResolvedValue(unavailable);
    await startTranscripts(f.manager, f.sink);
    await f.audio(OWNER, 1);
    const stored = createDeferred<void>();
    f.sink.mockImplementationOnce(() => stored.promise);
    const provider = lastRealtimeBridgeParams();
    provider.onTranscript?.("user", "First question?", true);
    provider.onTranscript?.("user", "Second question?", true);
    provider.onTranscript?.("assistant", "Both answers.", true);
    await vi.waitFor(() => expect(f.sink).toHaveBeenCalled());
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    stored.resolve();
    await vi.waitFor(() => expect(f.sink).toHaveBeenCalledTimes(3));
    expect(f.sink.mock.calls.map(([utterance]) => utterance.text)).toEqual([
      "First question?",
      "Second question?",
      "Both answers.",
    ]);
  });

  it("keeps a reply behind queued questions when someone starts speaking again", async () => {
    const f = await fixture();
    transcribeAudioFileMock.mockResolvedValue(unavailable);
    await startTranscripts(f.manager, f.sink);
    await f.audio(OWNER, 1);
    const stored = createDeferred<void>();
    f.sink.mockImplementationOnce(() => stored.promise);
    const provider = lastRealtimeBridgeParams();
    provider.onTranscript?.("user", "First question?", true);
    provider.onTranscript?.("user", "Second question?", true);
    provider.onTranscript?.("assistant", "Both answers.", true);
    await vi.waitFor(() => expect(f.sink).toHaveBeenCalled());
    const previous = f.streams.get(OWNER);
    const receiving = f.begin(OWNER);
    await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
    f.streams.get(OWNER)!.write(Buffer.alloc(96_000, 2));
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    stored.resolve();
    f.streams.get(OWNER)!.end();
    await receiving;
    await vi.waitFor(() => expect(f.sink).toHaveBeenCalledTimes(3));
    expect(f.sink.mock.calls.map(([utterance]) => utterance.text)).toEqual([
      "First question?",
      "Second question?",
      "Both answers.",
    ]);
  });

  it.each([true, false])(
    "binds the unfinished second input after standalone cancellation: %s",
    async (cancel) => {
      const f = await fixture();
      transcribeAudioFileMock.mockResolvedValue(unavailable);
      await startTranscripts(f.manager, f.sink);
      await f.audio(OWNER, 1);
      const provider = lastRealtimeBridgeParams();
      provider.onEvent?.({ direction: "server", type: "response.created", responseId: "first" });
      if (cancel) {
        provider.onEvent?.({
          direction: "server",
          type: "response.cancelled",
          responseId: "first",
        });
      }
      const previous = f.streams.get(OWNER);
      const calls = harness.realtimeSessionMock.sendAudio.mock.calls.length;
      const receiving = f.begin(OWNER);
      await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
      const stream = f.streams.get(OWNER)!;
      try {
        stream.write(Buffer.alloc(96000, 2));
        await vi.waitFor(() =>
          expect(harness.realtimeSessionMock.sendAudio.mock.calls.length).toBeGreaterThan(calls),
        );
        if (cancel) {
          provider.onEvent?.({
            direction: "server",
            type: "response.created",
            responseId: "second",
          });
        }
        provider.onTranscript?.("assistant", "Reply.", true);
        provider.onEvent?.({ direction: "client", type: "session.continuity.reset" });
      } finally {
        stream.end();
        await receiving;
        await f.entry.processingQueue;
        await stopTranscripts();
      }
      expect(f.sink.mock.calls.map(([row]) => row.text)).toEqual(cancel ? [] : ["Reply."]);
    },
  );

  it("binds the question at response creation before later speech starts", async () => {
    const f = await fixture();
    transcribeAudioFileMock.mockResolvedValue(unavailable);
    await startTranscripts(f.manager, f.sink);
    await f.audio(OWNER, 1);
    const provider = lastRealtimeBridgeParams();
    provider.onEvent?.({ direction: "server", type: "response.created" });
    const previous = f.streams.get(OWNER);
    const receiving = f.begin(OWNER);
    await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
    const stream = f.streams.get(OWNER)!;
    stream.write(Buffer.alloc(96_000, 2));
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    provider.onTranscript?.("assistant", "Earlier answer.", true);
    provider.onEvent?.({ direction: "client", type: "session.continuity.reset" });
    stream.end();
    await receiving;
    await f.entry.processingQueue;
    await stopTranscripts();
    expect(f.sink.mock.calls.map(([row]) => row.text)).toContain("Earlier answer.");
  });

  it("does not bind a later reply to the previous final audio tail", async () => {
    const f = await fixture();
    transcribeAudioFileMock.mockResolvedValue(unavailable);
    await startTranscripts(f.manager, f.sink);
    await f.audio(OWNER, 1);
    const provider = lastRealtimeBridgeParams();
    provider.onTranscript?.("assistant", "First answer.", true);
    provider.audioSink.sendAudio(Buffer.alloc(480, 1));
    const previous = f.streams.get(OWNER);
    const receiving = f.begin(OWNER);
    await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
    const stream = f.streams.get(OWNER)!;
    stream.write(Buffer.alloc(96_000, 2));
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    provider.onTranscript?.("assistant", "Later answer.", true);
    provider.onEvent?.({ direction: "client", type: "session.continuity.reset" });
    stream.end();
    await receiving;
    await f.entry.processingQueue;
    await stopTranscripts();
    expect(f.sink.mock.calls.map(([row]) => row.text)).not.toContain("Later answer.");
  });

  it("keeps a pending question ahead of its answer across voice detachment", async () => {
    resolveConfiguredRealtimeVoiceProviderMock.mockImplementation((params) => ({
      provider: { id: "openai" },
      capabilities: { supportsActivationNameGating: true, voices: ["marin", "cedar"] },
      providerConfig: {
        model: "gpt-realtime-2",
        voice: "marin",
        ...params?.providerConfigOverrides,
      },
    }));
    const { f, batch, provider, rows } = await askWithPendingBatch();
    try {
      provider.onTranscript?.("assistant", "Thursday at two.", true);
      const selection = registerRealtimeVoiceSelectionMock.mock.calls.at(-1)![0];
      await selection.changeVoice("cedar", { assertCurrent: () => {} });
      expect(lastRealtimeBridgeParams()).not.toBe(provider);
      expect(rows()).toEqual([]);
    } finally {
      batch.resolve();
      await f.entry.processingQueue;
    }
    await vi.waitFor(() =>
      expect(rows()).toEqual([
        ["Owner", "When is the review?"],
        ["Assistant", "Thursday at two."],
      ]),
    );
  });

  async function askThenChangeVoice(
    beforeChange: (setup: {
      f: Awaited<ReturnType<typeof fixture>>;
      provider: ReturnType<typeof lastRealtimeBridgeParams>;
    }) => void | Promise<void>,
  ) {
    resolveConfiguredRealtimeVoiceProviderMock.mockImplementation((params) => ({
      provider: { id: "openai" },
      capabilities: { supportsActivationNameGating: true, voices: ["marin", "cedar"] },
      providerConfig: {
        model: "gpt-realtime-2",
        voice: "marin",
        ...params?.providerConfigOverrides,
      },
    }));
    const { f, batch, provider, rows } = await askWithPendingBatch();
    batch.resolve();
    await f.entry.processingQueue;
    await beforeChange({ f, provider });
    const selection = registerRealtimeVoiceSelectionMock.mock.calls.at(-1)![0];
    await selection.changeVoice("cedar", { assertCurrent: () => {} });
    const replacement = lastRealtimeBridgeParams();
    expect(replacement).not.toBe(provider);
    return { f, replacement, replies: () => rows().filter(([speaker]) => speaker === "Assistant") };
  }

  it("orders a carried final behind its still pending original question", async () => {
    const answer = createDeferred<{ payloads: Array<{ text: string }> }>();
    agentCommandMock.mockReturnValueOnce(answer.promise);
    resolveConfiguredRealtimeVoiceProviderMock.mockImplementation((params) => ({
      provider: { id: "openai" },
      capabilities: { supportsActivationNameGating: true, voices: ["marin", "cedar"] },
      providerConfig: {
        model: "gpt-realtime-2",
        voice: "marin",
        ...params?.providerConfigOverrides,
      },
    }));
    const { f, batch, provider, rows } = await askWithPendingBatch();
    const consult = Promise.resolve(
      provider.onToolCall?.(
        {
          itemId: "review-item",
          callId: "review-call",
          name: "openclaw_agent_consult",
          args: { question: "When is the review?" },
        },
        lastRealtimeBridge().session,
      ),
    );
    await vi.waitFor(() => expect(agentCommandMock).toHaveBeenCalled());
    const selection = registerRealtimeVoiceSelectionMock.mock.calls.at(-1)![0];
    await selection.changeVoice("cedar", { assertCurrent: () => {} });
    const replacement = lastRealtimeBridgeParams();
    expect(replacement).not.toBe(provider);
    answer.resolve({ payloads: [{ text: "Thursday at two." }] });
    await consult;
    await vi.waitFor(() =>
      expect(sentUserMessages(lastRealtimeBridge().session)).toEqual([
        expect.stringContaining("Thursday at two."),
      ]),
    );
    try {
      replacement.onTranscript?.("assistant", "Thursday at two.", true);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(rows()).toEqual([]);
    } finally {
      batch.resolve();
      await f.entry.processingQueue;
    }
    await vi.waitFor(() =>
      expect(rows()).toEqual([
        ["Owner", "When is the review?"],
        ["Assistant", "Thursday at two."],
      ]),
    );
  });

  it("saves an unspoken answer once after a voice change", async () => {
    const answer = createDeferred<{ payloads: Array<{ text: string }> }>();
    agentCommandMock.mockReturnValueOnce(answer.promise);
    let consult: Promise<unknown> | undefined;
    const { replacement, replies } = await askThenChangeVoice(({ provider }) => {
      consult = Promise.resolve(
        provider.onToolCall?.(
          {
            itemId: "review-item",
            callId: "review-call",
            name: "openclaw_agent_consult",
            args: { question: "When is the review?" },
          },
          lastRealtimeBridge().session,
        ),
      );
    });
    answer.resolve({ payloads: [{ text: "Thursday at two." }] });
    await consult;
    expect(sentUserMessages(lastRealtimeBridge().session)).toEqual([
      expect.stringContaining("Thursday at two."),
    ]);
    expect(replies()).toEqual([]);
    replacement.onTranscript?.("assistant", "Thursday at two.", true);
    await vi.waitFor(() => expect(replies()).toEqual([["Assistant", "Thursday at two."]]));
  });

  it("saves a playing carried final flushed by the provider during leave", async () => {
    const answer = createDeferred<{ payloads: Array<{ text: string }> }>();
    agentCommandMock.mockReturnValueOnce(answer.promise);
    let consult: Promise<unknown> | undefined;
    const { f, replacement, replies } = await askThenChangeVoice(({ provider }) => {
      consult = Promise.resolve(
        provider.onToolCall?.(
          {
            itemId: "review-item",
            callId: "review-call",
            name: "openclaw_agent_consult",
            args: { question: "When is the review?" },
          },
          lastRealtimeBridge().session,
        ),
      );
    });
    answer.resolve({ payloads: [{ text: "Thursday at two." }] });
    await consult;
    expect(sentUserMessages(lastRealtimeBridge().session)).toEqual([
      expect.stringContaining("Thursday at two."),
    ]);
    expect(replies()).toEqual([]);
    replacement.audioSink.sendAudio(Buffer.alloc(24000, 16));
    lastRealtimeBridge().session.close.mockImplementationOnce(async () => {
      replacement.onTranscript?.("assistant", "Thursday at two.", true);
    });
    await f.manager.leave({ guildId: "g1" });
    await vi.waitFor(() => expect(replies()).toEqual([["Assistant", "Thursday at two."]]));
  });

  it("keeps an answer in its original recording across a voice change", async () => {
    const answer = createDeferred<{ payloads: Array<{ text: string }> }>();
    agentCommandMock.mockReturnValueOnce(answer.promise);
    let consult: Promise<unknown> | undefined;
    const { replacement, replies, f } = await askThenChangeVoice(({ provider }) => {
      consult = Promise.resolve(
        provider.onToolCall?.(
          {
            itemId: "review-item",
            callId: "review-call",
            name: "openclaw_agent_consult",
            args: { question: "When is the review?" },
          },
          lastRealtimeBridge().session,
        ),
      );
    });
    const nextSink = vi.fn();
    await startTranscripts(f.manager, nextSink, "notes-2");
    answer.resolve({ payloads: [{ text: "Thursday at two." }] });
    await consult;
    expect(sentUserMessages(lastRealtimeBridge().session)).toEqual([
      expect.stringContaining("Thursday at two."),
    ]);
    expect(replies()).toEqual([]);
    replacement.onTranscript?.("assistant", "Thursday at two.", true);
    await stopTranscripts();
    expect(nextSink).not.toHaveBeenCalled();
    expect(replies()).toEqual([]);
  });

  it("does not give a pending consult to a new recording before voice transfer", async () => {
    const answer = createDeferred<{ payloads: Array<{ text: string }> }>();
    agentCommandMock.mockReturnValueOnce(answer.promise);
    const nextSink = vi.fn();
    let consult: Promise<unknown> | undefined;
    let before = 0;
    const { replies } = await askThenChangeVoice(async ({ f, provider }) => {
      consult = Promise.resolve(
        provider.onToolCall?.(
          {
            itemId: "first-item",
            callId: "first-call",
            name: "openclaw_agent_consult",
            args: { question: "When is the review?" },
          },
          lastRealtimeBridge().session,
        ),
      );
      await vi.waitFor(() => expect(agentCommandMock).toHaveBeenCalled());
      await startTranscripts(f.manager, nextSink, "notes-2");
      transcribeAudioFileMock.mockResolvedValue({ text: "Second meeting question" });
      const previous = f.streams.get(OWNER);
      const receiving = f.begin(OWNER);
      await vi.waitFor(() => expect(f.streams.get(OWNER)).not.toBe(previous));
      f.streams.get(OWNER)!.end(Buffer.alloc(96000, 2));
      await receiving;
      await f.entry.processingQueue;
      await vi.waitFor(() => expect(nextSink).toHaveBeenCalled());
      before = harness.createRealtimeVoiceBridgeSessionMock.mock.calls.length;
    });
    answer.resolve({ payloads: [{ text: "Thursday at two." }] });
    await consult;
    const connections = harness.createRealtimeVoiceBridgeSessionMock.mock.calls
      .slice(before)
      .map((_, i) => harness.realtimeBridgeAt(before + i));
    const targets = connections.filter((c) =>
      sentUserMessages(c.session).some((text) => text.includes("Thursday at two.")),
    );
    expect(targets).toHaveLength(1);
    targets[0]!.bridgeParams.onTranscript?.("assistant", "Thursday at two.", true);
    await stopTranscripts();
    expect(nextSink.mock.calls.map(([row]) => row.text)).toEqual(["Second meeting question"]);
    expect(replies()).toEqual([]);
  });

  it("changes voice while an earlier reply is still being saved", async () => {
    const stored = createDeferred<void>();
    try {
      const { replies } = await askThenChangeVoice(({ f, provider }) => {
        f.sink.mockImplementation(() => stored.promise);
        provider.onTranscript?.("assistant", "Thursday at two.", true);
      });
      expect(replies()).toHaveLength(1);
      const stopped = vi.fn();
      const stopping = Promise.resolve(stopTranscripts()).then(stopped);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(stopped).not.toHaveBeenCalled();
      stored.resolve();
      await stopping;
    } finally {
      stored.resolve();
    }
  });

  it("keeps a later question behind an accepted reply", async () => {
    const f = await fixture();
    transcribeAudioFileMock.mockResolvedValue(unavailable);
    await startTranscripts(f.manager, f.sink);
    await f.audio(OWNER, 1);
    const stored = createDeferred<void>();
    f.sink.mockImplementationOnce(() => stored.promise);
    const provider = lastRealtimeBridgeParams();
    const spoken = ["First question?", "First answer.", "Second question?", "Second answer."];
    for (const [index, text] of spoken.entries()) {
      provider.onTranscript?.(index % 2 ? "assistant" : "user", text, true);
    }
    await vi.waitFor(() => expect(f.sink).toHaveBeenCalled());
    stored.resolve();
    await vi.waitFor(() => expect(f.sink).toHaveBeenCalledTimes(4));
    expect(f.sink.mock.calls.map(([utterance]) => utterance.text)).toEqual(spoken);
  });

  it.each(["stop", "leave", "reset-stop", "batch-first"])(
    "keeps one ordered question and answer when capture ends: %s",
    async (mode) => {
      const { f, batch, provider, rows } = await askWithPendingBatch();
      const stored = createDeferred<void>();
      const question = mode === "batch-first" ? "When is the review?" : "Review time?";
      const expected = [
        ["Owner", question],
        ["Assistant", "Thursday at two."],
      ];
      try {
        provider.onTranscript?.("user", "Review time?", true);
        provider.onTranscript?.("assistant", "Thursday at two.", true);
        if (mode === "reset-stop") {
          provider.onEvent?.({ direction: "client", type: "session.continuity.reset" });
        }
        if (mode === "batch-first") {
          f.sink.mockImplementationOnce(() => stored.promise);
          batch.resolve();
          await vi.waitFor(() => expect(rows()).toEqual([expected[0]]));
        }
        const ending = mode === "leave" ? f.manager.leave({ guildId: "g1" }) : stopTranscripts();
        stored.resolve();
        await ending;
        expect.soft(rows()).toEqual(expected);
      } finally {
        stored.resolve();
        batch.resolve();
        await f.entry.processingQueue;
      }
      expect(rows()).toEqual(expected);
    },
  );
  it.each([false, true])(
    "reconnect before first final, response acknowledged: %s",
    async (acknowledged) => {
      const { DiscordRealtimeSpeakerSession } = await import("./realtime-speaker-session.js");
      const observed = vi.spyOn(DiscordRealtimeSpeakerSession.prototype, "beginSpeakerTurn");
      try {
        const { f, batch, provider, rows } = await askWithPendingBatch();
        batch.resolve();
        await f.entry.processingQueue;
        const lane = observed.mock.contexts.at(-1)!;
        expect(lane).toBeDefined();
        const bridge = lastRealtimeBridge().session;
        const sent = () =>
          sentUserMessages(bridge).filter((s) => s.includes("Thursday at two.")).length;
        if (!(lane instanceof DiscordRealtimeSpeakerSession)) {
          throw new Error("Expected the active Discord speaker session");
        }
        lane.notify("Thursday at two.");
        await vi.waitFor(() => expect(sent()).toBe(1));
        if (acknowledged) {
          provider.onEvent?.({
            direction: "server",
            type: "response.created",
            responseId: "first",
          });
        }
        provider.onEvent?.({ direction: "client", type: "session.continuity.reset" });
        provider.onEvent?.({ direction: "client", type: "session.reconnect.ready" });
        await vi.waitFor(() => expect(sent()).toBe(2));
        provider.onEvent?.({ direction: "server", type: "response.created", responseId: "second" });
        provider.onTranscript?.("assistant", "Thursday at two.", true);
        await stopTranscripts();
        expect(rows()).toEqual([
          ["Owner", "When is the review?"],
          ["Assistant", "Thursday at two."],
        ]);
      } finally {
        observed.mockRestore();
      }
    },
  );
  it("queued origin cannot borrow speech after reset", async () => {
    const { DiscordRealtimeSpeakerSession } = await import("./realtime-speaker-session.js");
    const observed = vi.spyOn(DiscordRealtimeSpeakerSession.prototype, "beginSpeakerTurn");
    try {
      const { f, batch, provider, rows } = await askWithPendingBatch();
      batch.resolve();
      await f.entry.processingQueue;
      const lane = observed.mock.contexts.at(-1);
      if (!(lane instanceof DiscordRealtimeSpeakerSession)) {
        throw new Error("No speaker session");
      }
      provider.onEvent?.({ direction: "client", type: "session.continuity.reset" });
      provider.onEvent?.({ direction: "client", type: "session.reconnect.ready" });
      lane.notify("Old notice.");
      await vi.waitFor(() =>
        expect(
          sentUserMessages(lastRealtimeBridge().session).some((s) => s.includes("Old notice.")),
        ).toBe(true),
      );
      await f.audio(OWNER, 2);
      await f.entry.processingQueue;
      provider.onEvent?.({ direction: "server", type: "response.created", responseId: "notice" });
      provider.onTranscript?.("assistant", "Old notice.", true);
      await stopTranscripts();
      expect(rows().map((row) => row[1])).not.toContain("Old notice.");
    } finally {
      observed.mockRestore();
    }
  });
  it("drops a reply to speech that a provider reset interrupted", async () => {
    const { f, batch, provider, rows } = await askWithPendingBatch();
    provider.onEvent?.({ direction: "client", type: "session.continuity.reset" });
    provider.onTranscript?.("assistant", "Unproven answer.", true);
    batch.resolve();
    await f.entry.processingQueue;
    await stopTranscripts();
    expect(rows()).toEqual([["Owner", "When is the review?"]]);
  });

  it("waits for a reply on leave when stop already ended the recording", async () => {
    const { f, batch, provider, rows } = await askWithPendingBatch();
    const stored = createDeferred<void>();
    f.sink.mockImplementation(() => stored.promise);
    try {
      provider.onTranscript?.("assistant", "Thursday at two.", true);
      const stopped = stopTranscripts();
      await vi.waitFor(() => expect(rows()).toHaveLength(1));
      const left = vi.fn();
      const leaving = f.manager.leave({ guildId: "g1" }).then(left);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(left).not.toHaveBeenCalled();
      stored.resolve();
      await Promise.all([stopped, leaving]);
    } finally {
      stored.resolve();
      batch.resolve();
    }
  });

  it("keeps a reply out of a recording that replaced its own", async () => {
    const { f, batch, provider } = await askWithPendingBatch();
    provider.onTranscript?.("assistant", "Earlier recording.", true);
    const replacement = vi.fn();
    await startTranscripts(f.manager, replacement, "notes-2");
    provider.onTranscript?.("assistant", "Still the earlier speaker session.", true);
    batch.resolve();
    await f.entry.processingQueue;
    expect(replacement).not.toHaveBeenCalled();
  });

  it("leaves out replies from providers that merge several replies into one final", async () => {
    resolveConfiguredRealtimeVoiceProviderMock.mockReturnValue({
      provider: { id: "openai" },
      capabilities: { supportsActivationNameGating: false, handlesAgentConsult: true },
      providerConfig: { model: "gpt-live-1", voice: "marin" },
    });
    const { f, batch, provider, rows } = await askWithPendingBatch(false);
    provider.onTranscript?.("assistant", "Notice and answer.", true);
    batch.resolve();
    await f.entry.processingQueue;
    await vi.waitFor(() => expect(rows()).toEqual([["Owner", "When is the review?"]]));
    await stopTranscripts();
    expect(rows()).toHaveLength(1);
  });
});
