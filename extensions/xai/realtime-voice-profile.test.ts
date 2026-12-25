import {
  createCapturedPluginRegistration,
  requireRegisteredProvider,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openRealtimeBridge, parseSent } from "./realtime-voice-provider.test-support.js";

const { FakeWebSocket } = await vi.hoisted(() => import("./realtime-voice-socket.test-support.js"));
vi.mock("./ws-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ws-runtime.js")>()),
  WebSocket: FakeWebSocket,
}));

beforeEach(() => {
  FakeWebSocket.instances = [];
  vi.resetModules();
});
afterEach(() => {
  vi.doUnmock("./model-profiles/realtime-conversation.generated.js");
  vi.resetModules();
});

it.each([false, true])(
  "projects realtime defaults through the registered bridge (alternate=%s)",
  async (alternate) => {
    const expected = alternate
      ? {
          voice: "sal",
          turnDetection: { threshold: 0.4, prefixPaddingMs: 12, silenceDurationMs: 45 },
        }
      : {
          voice: "eve",
          turnDetection: { threshold: 0.85, prefixPaddingMs: 333, silenceDurationMs: 500 },
        };
    if (alternate) {
      vi.doMock("./model-profiles/realtime-conversation.generated.js", async (importOriginal) => {
        type ProfileModule = typeof import("./model-profiles/realtime-conversation.generated.js");
        const actual = await importOriginal<ProfileModule>();
        const originalDefaults = actual.XAI_REALTIME_CONVERSATION_DEFAULTS;
        return {
          ...actual,
          XAI_REALTIME_CONVERSATION_DEFAULTS: {
            ...originalDefaults,
            voice: expected.voice,
            turnDetection: { ...originalDefaults.turnDetection, ...expected.turnDetection },
          },
        };
      });
    }
    const { default: plugin } = await import("./index.js");
    const { XAI_REALTIME_CONVERSATION_DEFAULTS: defaults } =
      await import("./model-profiles/realtime-conversation.generated.js");
    const before = structuredClone(defaults);
    const captured = createCapturedPluginRegistration({ id: "xai", name: "xAI", source: "test" });
    plugin.register(captured.api);
    const provider = requireRegisteredProvider(captured.realtimeVoiceProviders, "xai");
    expect(provider.aliases).toEqual(["xai-realtime-voice", "grok-voice"]);
    expect(provider.voices).toEqual(["eve", "ara", "rex", "sal", "leo"]);
    expect(provider.resolveConfig?.({ cfg: {}, rawConfig: {} })).toMatchObject({
      voice: undefined,
      vadThreshold: undefined,
      prefixPaddingMs: undefined,
      silenceDurationMs: undefined,
    });
    expect(FakeWebSocket.instances).toEqual([]);
    for (const [overrides, voice, threshold, prefixPadding, silenceDuration] of [
      [
        {},
        expected.voice,
        expected.turnDetection.threshold,
        expected.turnDetection.prefixPaddingMs,
        expected.turnDetection.silenceDurationMs,
      ],
      [
        {
          speakerVoice: "ARA",
          voice: "rex",
          vadThreshold: 0.2,
          prefixPaddingMs: 25,
          silenceDurationMs: 40,
        },
        "ara",
        0.2,
        25,
        40,
      ],
      [
        { voice: "custom-voice", vadThreshold: 0, prefixPaddingMs: 0, silenceDurationMs: 0 },
        "custom-voice",
        expected.turnDetection.threshold,
        0,
        0,
      ],
    ] as const) {
      const bridge = provider.createBridge({
        providerConfig: { apiKey: "xai-test", ...overrides }, // pragma: allowlist secret
        instructions: "Synthetic conversation",
        onAudio: vi.fn(),
        onClearAudio: vi.fn(),
      });
      try {
        const socket = await openRealtimeBridge(bridge, FakeWebSocket.instances.length);
        expect(parseSent(socket).filter(({ type }) => type === "session.update")).toEqual([
          {
            type: "session.update",
            session: {
              instructions: "Synthetic conversation",
              voice,
              output_modalities: ["audio"],
              turn_detection: {
                type: "server_vad",
                threshold,
                prefix_padding_ms: prefixPadding,
                silence_duration_ms: silenceDuration,
              },
              audio: {
                input: {
                  format: { type: "audio/pcmu" },
                  transcription: { model: "grok-transcribe" },
                },
                output: { format: { type: "audio/pcmu" } },
              },
            },
          },
        ]);
      } finally {
        await bridge.close();
      }
    }
    expect(defaults).toEqual(before);
  },
);

it("takes input transcription from the conversation profile when resumption is enabled", async () => {
  vi.doMock("./model-profiles/realtime-conversation.generated.js", async (importOriginal) => {
    const actual =
      await importOriginal<typeof import("./model-profiles/realtime-conversation.generated.js")>();
    return {
      ...actual,
      XAI_REALTIME_CONVERSATION_DEFAULTS: {
        ...actual.XAI_REALTIME_CONVERSATION_DEFAULTS,
        inputTranscriptionModel: "alternate-transcriber",
      },
    };
  });
  const { buildXaiRealtimeVoiceProvider } = await import("./realtime-voice-provider.js");
  const bridge = buildXaiRealtimeVoiceProvider().createBridge({
    providerConfig: { apiKey: "xai-test", sessionResumption: true }, // pragma: allowlist secret
    onAudio: vi.fn(),
    onClearAudio: vi.fn(),
  });
  try {
    const socket = await openRealtimeBridge(bridge);
    const update = parseSent(socket).find(({ type }) => type === "session.update");
    expect(update?.session).toMatchObject({
      resumption: { enabled: true },
      audio: { input: { transcription: { model: "alternate-transcriber" } } },
    });
  } finally {
    await bridge.close();
  }
});
