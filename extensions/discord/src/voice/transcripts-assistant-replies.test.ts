import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createDiscordRecordingFixture } from "./transcripts-recording.test-support.js";
import { defineDiscordVoiceTests } from "./voice-test-harness.test-support.js";

const OWNER = "100000000000000001";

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

  it.each(["stop", "leave"] as const)(
    "saves a received reply on %s without waiting for batch transcription",
    async (action) => {
      const { f, batch, provider, rows } = await askWithPendingBatch();
      const stored = createDeferred<void>();
      f.sink.mockImplementation(() => stored.promise);
      try {
        provider.onTranscript?.("assistant", "Thursday at two.", true);
        const finished = vi.fn();
        const ending = Promise.resolve(action === "stop" ? stopTranscripts() : f.entry.stop()).then(
          finished,
        );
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
