import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildOpenAIRealtimeVoiceProvider } from "./realtime-voice-provider.js";
import { createOpenAIRealtimeTestSupport } from "./realtime-voice-test-support.js";

const mocks = await vi.hoisted(async () => {
  const { createOpenAIRealtimeMockState } = await import("./realtime-voice-test-support.js");
  return createOpenAIRealtimeMockState();
});

vi.mock("openclaw/plugin-sdk/websocket-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/websocket-runtime")>()),
  WebSocket: mocks.FakeWebSocket,
}));

vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: mocks.fetchWithSsrFGuardMock,
}));

const profileAutoResponse = vi.hoisted(() => vi.fn<() => boolean | undefined>());
vi.mock("./model-profiles/realtime-conversation.generated.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./model-profiles/realtime-conversation.generated.js")>();
  return {
    ...actual,
    OPENAI_REALTIME_CONVERSATION_DEFAULTS: {
      ...actual.OPENAI_REALTIME_CONVERSATION_DEFAULTS,
      voice: "cedar",
      turnDetection: {
        ...actual.OPENAI_REALTIME_CONVERSATION_DEFAULTS.turnDetection,
        get createResponse() {
          return (
            profileAutoResponse() ??
            actual.OPENAI_REALTIME_CONVERSATION_DEFAULTS.turnDetection.createResponse
          );
        },
        threshold: 0.37,
        prefixPaddingMs: 180,
        silenceDurationMs: 720,
      },
    },
  };
});

const {
  connectReadyBridge,
  createNativeBridge,
  createQuicksilverBrowserBrokerFixture,
  emitServerEvent,
  hasSentEventType,
  mockRealtimeClientSecretResponse,
  parseSent,
  requireFetchJsonBody,
  requireNestedRecord,
  requireRecord,
  resetTestState,
  restoreTestEnvironment,
} = createOpenAIRealtimeTestSupport({ ...mocks, buildOpenAIRealtimeVoiceProvider });

const providerConfig = { apiKey: "test-api-key" };
const azureEndpoint = "https://example.openai.azure.com";
const generatedVad = {
  type: "server_vad",
  threshold: 0.37,
  prefix_padding_ms: 180,
  silence_duration_ms: 720,
};

describe("OpenAI conversational turn detection", () => {
  beforeEach(resetTestState);
  afterEach(restoreTestEnvironment);

  it.each([
    ["OpenAI", {}, { interrupt_response: false }],
    ["Azure GA", { azureEndpoint }, {}],
    ["Azure preview", { azureEndpoint, azureApiVersion: "2024-10-01-preview" }, {}],
  ] as const)("uses the profile across %s response updates", async (route, config, interrupt) => {
    const bridge = createNativeBridge({
      providerConfig: { ...providerConfig, ...config, interruptResponseOnInputAudio: true },
      interruptResponseOnInputAudio: false,
    });
    try {
      const socket = await connectReadyBridge(bridge);
      const initial = parseSent(socket)[0]?.session;
      const voice = route === "Azure preview" ? initial?.voice : initial?.audio?.output?.voice;
      expect(voice).toBe("cedar");
      bridge.triggerGreeting?.("Say hello.");
      emitServerEvent(socket, { type: "response.done" });
      const updates = parseSent(socket)
        .filter((event) => event.type === "session.update")
        .map(({ session }) =>
          route === "Azure preview"
            ? session?.turn_detection
            : session?.audio?.input?.turn_detection,
        );
      expect(updates).toStrictEqual([
        { ...generatedVad, create_response: true, ...interrupt },
        { ...generatedVad, create_response: false, ...interrupt },
        { ...generatedVad, create_response: true, ...interrupt },
      ]);
    } finally {
      await bridge.close();
    }
  });

  it.each([
    ["OpenAI", {}, "ash"],
    ["Azure GA", { azureEndpoint, speakerVoice: " Verse " }, "verse"],
    ["Azure preview", { azureEndpoint, azureApiVersion: "2024-10-01-preview" }, "ash"],
  ] as const)("prefers the configured voice on %s", async (route, config, expected) => {
    const bridge = createNativeBridge({
      providerConfig: { ...providerConfig, ...config, voice: " Ash " },
    });
    try {
      const socket = await connectReadyBridge(bridge);
      const session = parseSent(socket)[0]?.session;
      const voice = route === "Azure preview" ? session?.voice : session?.audio?.output?.voice;
      expect(voice).toBe(expected);
    } finally {
      await bridge.close();
    }
  });

  it.each([
    ["profile", undefined, undefined, "cedar"],
    ["unsupported configured voice", "nova", undefined, "cedar"],
    ["configured voice", " Ash ", undefined, "ash"],
    ["invalid request", "ash", "unknown", "ash"],
    ["request", "ash", " Verse ", "verse"],
  ] as const)("uses %s for browser and gateway voice", async (_, saved, voice, expected) => {
    const { broker, createBrowserSession } = createQuicksilverBrowserBrokerFixture();
    const provider = buildOpenAIRealtimeVoiceProvider({ quicksilverBrowserSessionBroker: broker });
    const request = { providerConfig: { ...providerConfig, voice: saved }, voice };
    mockRealtimeClientSecretResponse();
    const browser = await provider.createBrowserSession?.(request);
    expect(browser).toMatchObject({ voice: expected });
    expect(requireFetchJsonBody()).toHaveProperty("session.audio.output.voice", expected);

    await provider.createBrowserSession?.({
      ...request,
      clientControl: { owner: "gateway" },
      gatewayControl: { bindBridge: vi.fn(), bindControl: vi.fn() },
    });
    expect(createBrowserSession).toHaveBeenCalledOnce();
    expect(createBrowserSession.mock.calls[0]?.[0]).toMatchObject({
      voice: expected,
      gaSession: { audio: { output: { voice: expected } } },
    });
  });

  it.each([
    [undefined, false],
    [true, true],
  ] as const)("keeps zero VAD values on manual replies, interrupt=%s", async (value, expected) => {
    const bridge = createNativeBridge({
      providerConfig: {
        ...providerConfig,
        vadThreshold: 0,
        prefixPaddingMs: 0,
        silenceDurationMs: 0,
        interruptResponseOnInputAudio: value,
      },
      autoRespondToAudio: false,
    });
    try {
      const socket = await connectReadyBridge(bridge);
      expect(parseSent(socket)[0]?.session?.audio?.input?.turn_detection).toStrictEqual({
        type: "server_vad",
        threshold: 0,
        prefix_padding_ms: 0,
        silence_duration_ms: 0,
        create_response: false,
        interrupt_response: expected,
      });
    } finally {
      await bridge.close();
    }
  });

  describe("manual-only profile", () => {
    beforeEach(() => {
      profileAutoResponse.mockReturnValue(false);
    });
    afterEach(() => {
      profileAutoResponse.mockReset();
    });

    it.each([
      ["OpenAI", {}, undefined, [false]],
      ["explicit automatic", {}, true, [true, false, true]],
      ["Azure GA", { azureEndpoint }, undefined, [false]],
      [
        "Azure preview",
        { azureEndpoint, azureApiVersion: "2024-10-01-preview" },
        undefined,
        [false],
      ],
    ] as const)(
      "preserves %s response creation after a greeting",
      async (_, config, autoRespondToAudio, expected) => {
        const bridge = createNativeBridge({
          providerConfig: { ...providerConfig, ...config },
          autoRespondToAudio,
        });
        try {
          const socket = await connectReadyBridge(bridge);
          bridge.triggerGreeting?.("Say hello.");
          expect(hasSentEventType(socket, "response.create")).toBe(true);
          emitServerEvent(socket, { type: "response.done" });
          const updates = parseSent(socket)
            .filter((event) => event.type === "session.update")
            .map(({ session }) => session?.audio?.input?.turn_detection ?? session?.turn_detection);
          expect(updates.map((vad) => vad?.create_response)).toEqual(expected);
          for (const vad of updates) {
            if ("azureEndpoint" in config) {
              expect(vad).not.toHaveProperty("interrupt_response");
            } else {
              expect(vad).toHaveProperty("interrupt_response", true);
            }
          }
        } finally {
          await bridge.close();
        }
      },
    );

    it("keeps response creation separate from interruption in both browser sessions", async () => {
      const { broker, createBrowserSession } = createQuicksilverBrowserBrokerFixture();
      const provider = buildOpenAIRealtimeVoiceProvider({
        quicksilverBrowserSessionBroker: broker,
      });
      mockRealtimeClientSecretResponse();
      await provider.createBrowserSession?.({ providerConfig });
      const direct = requireNestedRecord(requireFetchJsonBody(), ["session", "audio", "input"]);
      expect(direct.turn_detection).toStrictEqual({
        type: "server_vad",
        create_response: false,
        interrupt_response: true,
      });

      await provider.createBrowserSession?.({
        providerConfig,
        clientControl: { owner: "gateway" },
        gatewayControl: { bindBridge: vi.fn(), bindControl: vi.fn() },
      });
      const routed = requireNestedRecord(createBrowserSession.mock.calls[0]?.[0], [
        "gaSession",
        "audio",
        "input",
      ]);
      expect(routed.turn_detection).toStrictEqual({
        ...generatedVad,
        create_response: false,
        interrupt_response: true,
      });
    });
  });

  it("applies request, provider and profile values independently on gateway calls", async () => {
    const { broker, createBrowserSession } = createQuicksilverBrowserBrokerFixture();
    const provider = buildOpenAIRealtimeVoiceProvider({ quicksilverBrowserSessionBroker: broker });
    await provider.createBrowserSession?.({
      providerConfig: { ...providerConfig, vadThreshold: 0.8, prefixPaddingMs: 230 },
      clientControl: { owner: "gateway" },
      gatewayControl: { bindBridge: vi.fn(), bindControl: vi.fn() },
      vadThreshold: 0,
    });
    const request = createBrowserSession.mock.calls[0]?.[0];
    const input = requireNestedRecord(request, ["gaSession", "audio", "input"]);
    expect(input.turn_detection).toStrictEqual({
      type: "server_vad",
      threshold: 0,
      prefix_padding_ms: 230,
      silence_duration_ms: 720,
      create_response: true,
      interrupt_response: true,
    });
  });

  it("leaves omitted browser VAD values to the service and GPT Live to its broker", async () => {
    const { broker, createBrowserSession } = createQuicksilverBrowserBrokerFixture();
    const provider = buildOpenAIRealtimeVoiceProvider({ quicksilverBrowserSessionBroker: broker });
    mockRealtimeClientSecretResponse();
    await provider.createBrowserSession?.({ providerConfig });
    const input = requireNestedRecord(requireFetchJsonBody(), ["session", "audio", "input"]);
    expect(input.turn_detection).toStrictEqual({
      type: "server_vad",
      create_response: true,
      interrupt_response: true,
    });
    await provider.createBrowserSession?.({ providerConfig, model: "gpt-live-1" });
    expect(createBrowserSession).toHaveBeenCalledOnce();
    const request = createBrowserSession.mock.calls[0]?.[0];
    expect(request).toMatchObject({ model: "gpt-live-1" });
    expect(requireRecord(request, "GPT Live broker request").voice).toBeUndefined();
    expect(requireNestedRecord(request, ["providerConfig"])).toStrictEqual({
      apiKey: "test-api-key",
    });
    expect(request).not.toHaveProperty("gaSession");
    expect(request).not.toHaveProperty("gaSideband");
    for (const key of ["vadThreshold", "prefixPaddingMs", "silenceDurationMs"]) {
      expect(request).not.toHaveProperty(key);
    }
  });
});

describe("OpenAI conversation input defaults", () => {
  const configured = { inputTranscriptionModel: " custom ", interruptResponseOnInputAudio: true };
  const azurePreview = { azureEndpoint, azureApiVersion: "2024-10-01-preview" };
  let buildProvider: typeof buildOpenAIRealtimeVoiceProvider;

  beforeAll(async () => {
    vi.resetModules();
    vi.doMock(
      "./model-profiles/azure-realtime-conversation.generated.js",
      async (importOriginal) => ({
        ...(await importOriginal<
          typeof import("./model-profiles/azure-realtime-conversation.generated.js")
        >()),
        OPENAI_AZURE_REALTIME_CONVERSATION_DEFAULTS: {
          inputTranscriptionModel: "azure-transcribe",
        },
      }),
    );
    vi.doMock("./model-profiles/realtime-conversation.generated.js", async (importOriginal) => {
      const actual =
        await importOriginal<
          typeof import("./model-profiles/realtime-conversation.generated.js")
        >();
      const defaults = actual.OPENAI_REALTIME_CONVERSATION_DEFAULTS;
      return {
        ...actual,
        OPENAI_REALTIME_CONVERSATION_DEFAULTS: {
          ...defaults,
          inputTranscriptionModel: "fixture-transcribe",
          turnDetection: { ...defaults.turnDetection, interruptResponse: false },
        },
      };
    });
    buildProvider = (await import("./realtime-voice-provider.js")).buildOpenAIRealtimeVoiceProvider;
  });
  afterAll(() => {
    vi.doUnmock("./model-profiles/azure-realtime-conversation.generated.js");
    vi.doUnmock("./model-profiles/realtime-conversation.generated.js");
    vi.resetModules();
  });
  beforeEach(resetTestState);
  afterEach(restoreTestEnvironment);

  it.each([
    ["profile", {}, undefined, "fixture-transcribe", false],
    ["automatic", { inputTranscriptionModel: " " }, true, "fixture-transcribe", true],
    ["configured", configured, false, "custom", true],
    ["Azure GA", { azureEndpoint }, undefined, "azure-transcribe", false],
    ["Azure preview", azurePreview, undefined, "azure-transcribe", false],
    ["configured Azure GA", { azureEndpoint, ...configured }, false, "custom", true],
    ["configured Azure preview", { ...azurePreview, ...configured }, false, "custom", true],
  ] as const)("honors %s input policy", async (_, config, auto, model, interrupt) => {
    const onClearAudio = vi.fn();
    const bridge = buildProvider().createBridge({
      providerConfig: { ...providerConfig, ...config },
      autoRespondToAudio: auto,
      onAudio: vi.fn(),
      onClearAudio,
      getPlaybackState: () => [{ itemId: "assistant", audioEndMs: 300 }],
    });
    try {
      const socket = await connectReadyBridge(bridge);
      const session = parseSent(socket)[0]?.session;
      const input = session?.audio?.input;
      const vad = input?.turn_detection ?? session?.turn_detection;
      expect(input?.transcription ?? session?.input_audio_transcription).toStrictEqual({ model });
      expect(vad).toHaveProperty("create_response", auto ?? true);
      if ("azureEndpoint" in config) {
        expect(vad).not.toHaveProperty("interrupt_response");
      } else {
        expect(vad).toHaveProperty("interrupt_response", interrupt);
      }
      emitServerEvent(socket, { type: "input_audio_buffer.speech_started" });
      expect(onClearAudio).toHaveBeenCalledTimes(interrupt ? 1 : 0);
      expect(hasSentEventType(socket, "conversation.item.truncate")).toBe(interrupt);
    } finally {
      await bridge.close();
    }
  });

  it.each([
    [{}, "fixture-transcribe", false],
    [configured, "custom", true],
  ] as const)("uses browser and gateway input policy for %j", async (config, model, interrupt) => {
    const { broker, createBrowserSession } = createQuicksilverBrowserBrokerFixture();
    const provider = buildProvider({ quicksilverBrowserSessionBroker: broker });
    const request = { providerConfig: { ...providerConfig, ...config } };
    mockRealtimeClientSecretResponse();
    await provider.createBrowserSession?.(request);
    const direct = requireNestedRecord(requireFetchJsonBody(), ["session", "audio", "input"]);
    expect(direct.transcription).toStrictEqual({ model });
    expect(direct.turn_detection).toStrictEqual({
      type: "server_vad",
      create_response: true,
      interrupt_response: false,
    });
    await provider.createBrowserSession?.({
      ...request,
      clientControl: { owner: "gateway" },
      gatewayControl: { bindBridge: vi.fn(), bindControl: vi.fn() },
    });
    const brokerRequest = createBrowserSession.mock.calls[0]?.[0];
    const input = requireNestedRecord(brokerRequest, ["gaSession", "audio", "input"]);
    expect(input.transcription).toStrictEqual({ model });
    expect(input.turn_detection).toMatchObject({
      create_response: true,
      interrupt_response: interrupt,
    });
  });
});
