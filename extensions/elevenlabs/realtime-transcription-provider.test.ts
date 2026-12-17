import { createServer } from "node:http";
import { promisify } from "node:util";
import {
  capturePluginRegistration,
  requireRegisteredProvider,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  createRealtimeTranscriptionWebSocketSession,
  type RealtimeTranscriptionProviderPlugin,
  type RealtimeTranscriptionSessionCreateRequest,
} from "openclaw/plugin-sdk/realtime-transcription-session";
import { rawDataToString } from "openclaw/plugin-sdk/webhook-ingress";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocketServer } from "ws";
import { listenOnLoopback } from "../test-support/hanging-loopback-server.js";

const { resolveApiKeyMock } = vi.hoisted(() => ({ resolveApiKeyMock: vi.fn() }));

// mock-isolation: Credential fallback is fixture-owned; never read real provider credentials.
vi.mock("./config-api.js", () => ({
  resolveElevenLabsApiKeyWithProfileFallback: resolveApiKeyMock,
}));

import { buildElevenLabsRealtimeTranscriptionProvider } from "./realtime-transcription-provider-factory.js";

const savedKey = vi.fn<(lookup: object) => Promise<string | undefined>>();
const provider = buildElevenLabsRealtimeTranscriptionProvider({
  createRealtimeTranscriptionWebSocketSession,
  isProviderAuthProfileConfiguredAsync: async (lookup) => (await savedKey(lookup)) !== undefined,
  resolveProviderAuthProfileApiKey: savedKey,
});

async function registeredProvider(overrides?: {
  segmentation?: { mode: "manual" };
  inputAudio?: { encoding: "pcm16"; sampleRateHz: number; channels: 1 };
}) {
  if (overrides) {
    vi.resetModules();
    onTestFinished(() => {
      vi.doUnmock("./model-profiles/realtime-transcription.generated.js");
      vi.resetModules();
    });
    vi.doMock("./model-profiles/realtime-transcription.generated.js", async (importOriginal) => {
      const actual =
        await importOriginal<
          typeof import("./model-profiles/realtime-transcription.generated.js")
        >();
      return {
        ...actual,
        ELEVENLABS_REALTIME_TRANSCRIPTION_DEFAULTS: {
          ...actual.ELEVENLABS_REALTIME_TRANSCRIPTION_DEFAULTS,
          ...overrides,
        },
      };
    });
  }
  const { default: plugin } = await import("./index.js");
  const { realtimeTranscriptionProviders } = capturePluginRegistration({
    id: "elevenlabs",
    register: plugin.register,
  });
  return requireRegisteredProvider(realtimeTranscriptionProviders, "elevenlabs");
}

const committed = { message_type: "committed_transcript", text: "yes" };
const timestamped = { message_type: "committed_transcript_with_timestamps", text: "yes" };
const committedNo = { ...committed, text: "no" };
const timestampedNo = { ...timestamped, text: "no" };
const partial = (text: string) => ({ message_type: "partial_transcript", text });
const pair = [committed, timestamped];

let cleanup: (() => Promise<void>) | undefined;

async function createSession(
  eventsByConnection: Record<string, unknown>[][],
  sessionOptions: Partial<RealtimeTranscriptionSessionCreateRequest> = {},
  initialEvent = { message_type: "session_started" },
  sessionProvider: RealtimeTranscriptionProviderPlugin = provider,
) {
  const server = createServer();
  const wss = new WebSocketServer({ server, maxPayload: 1024 * 1024 });
  const requests: URL[] = [];
  const chunks: { audio_base_64: string; commit?: boolean }[] = [];
  const apiKeys: unknown[] = [];
  let connectionCount = 0;
  wss.on("connection", (ws, request) => {
    ws.on("message", (data) => chunks.push(JSON.parse(rawDataToString(data))));
    requests.push(new URL(request.url ?? "/", "http://127.0.0.1"));
    apiKeys.push(request.headers["xi-api-key"]);
    for (const event of [initialEvent, ...(eventsByConnection[connectionCount++] ?? [])]) {
      ws.send(JSON.stringify(event));
    }
    if (initialEvent.message_type !== "session_started") {
      ws.close();
    }
  });
  const port = await listenOnLoopback(server);
  const session = sessionProvider.createSession({
    ...sessionOptions,
    providerConfig: {
      ...sessionOptions.providerConfig,
      apiKey: sessionOptions.providerConfig?.apiKey ?? "fixture-value",
      baseUrl: sessionOptions.providerConfig?.baseUrl ?? `http://127.0.0.1:${port}`,
    },
  });
  cleanup = async () => {
    session.close();
    for (const ws of wss.clients) {
      ws.terminate();
    }
    await promisify(wss.close.bind(wss))();
    await promisify(server.close.bind(server))();
  };
  return { session, requests, apiKeys, chunks, wss };
}

describe("buildElevenLabsRealtimeTranscriptionProvider", () => {
  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
    vi.unstubAllEnvs();
    resolveApiKeyMock.mockReset();
    savedKey.mockReset();
  });

  it.each([
    ["authored default", undefined, {}, "vad"],
    ["blank authored override", undefined, { commitStrategy: " " }, "vad"],
    ["explicit manual override", undefined, { commitStrategy: " MANUAL " }, "manual"],
    ["alternate default", "manual", {}, "manual"],
    ["blank alternate override", "manual", { commit_strategy: " " }, "manual"],
    ["explicit VAD override", "manual", { commit_strategy: " VAD " }, "vad"],
    [
      "camel-case override precedence",
      "manual",
      { commitStrategy: "vad", commit_strategy: "manual" },
      "vad",
    ],
  ] as const)(
    "uses the %s in the registered URL and audio commits",
    async (_name, generatedMode, providerConfig, commitStrategy) => {
      const registered = await registeredProvider(
        generatedMode ? { segmentation: { mode: generatedMode } } : undefined,
      );
      expect(registered.aliases).toEqual(["elevenlabs-realtime", "scribe-v2-realtime"]);
      const { session, requests, chunks, apiKeys } = await createSession(
        [],
        { providerConfig },
        undefined,
        registered,
      );
      await session.connect();
      expect(requests).toHaveLength(1);
      expect(requests[0]?.pathname).toBe("/v1/speech-to-text/realtime");
      expect(Object.fromEntries(requests[0]!.searchParams)).toEqual({
        model_id: "scribe_v2_realtime",
        audio_format: "ulaw_8000",
        commit_strategy: commitStrategy,
        include_timestamps: "false",
        include_language_detection: "false",
      });
      expect(apiKeys).toEqual(["fixture-value"]);
      const frames = [Buffer.alloc(800, 0x20), Buffer.alloc(6399, 0xff), Buffer.alloc(1, 0xff)];
      for (const frame of frames) {
        session.sendAudio(frame);
      }
      session.close();
      await vi.waitFor(() => expect(chunks).toHaveLength(frames.length + 1));
      expect(chunks).toEqual([
        ...frames.map((frame, index) => ({
          message_type: "input_audio_chunk",
          audio_base_64: frame.toString("base64"),
          sample_rate: 8000,
          commit: commitStrategy === "manual" && index === 2,
        })),
        {
          message_type: "input_audio_chunk",
          audio_base_64: "",
          sample_rate: 8000,
          commit: true,
        },
      ]);
    },
  );

  it.each([
    [{}, "pcm_16000", 16000, 2, 0],
    [{ audioFormat: "ulaw_8000" }, "ulaw_8000", 16000, 1, 0xff],
    [{ sampleRate: 8000 }, "pcm_16000", 8000, 2, 0],
    [{ audio_format: "ulaw_8000", sample_rate: "8000" }, "ulaw_8000", 8000, 1, 0xff],
    [{ audioFormat: "  ", sampleRate: 0 }, "pcm_16000", 16000, 2, 0],
  ] as const)(
    "keeps audio overrides independent at the manual pause boundary for %j",
    async (overrides, format, rate, width, silence) => {
      // A test-only carrier makes hardcoded values visible. The phone relay still requires PCMU.
      const registered = await registeredProvider({
        inputAudio: { encoding: "pcm16", sampleRateHz: 16000, channels: 1 },
      });
      const { session, requests, chunks } = await createSession(
        [],
        { providerConfig: { ...overrides, commitStrategy: "manual" } },
        undefined,
        registered,
      );
      await session.connect();
      expect(requests[0]?.searchParams.get("audio_format")).toBe(format);
      const pause = rate * width * 0.8;
      const frames = [
        Buffer.alloc(80 * width, 0x20),
        Buffer.alloc(pause - width, silence),
        Buffer.alloc(width, silence),
        Buffer.alloc(pause, silence),
      ];
      for (const frame of frames) {
        session.sendAudio(frame);
      }
      session.close();
      await vi.waitFor(() => expect(chunks).toHaveLength(frames.length + 1));
      expect(chunks).toEqual([
        ...frames.map((frame, index) => ({
          message_type: "input_audio_chunk",
          audio_base_64: frame.toString("base64"),
          sample_rate: rate,
          commit: index === 2,
        })),
        { message_type: "input_audio_chunk", audio_base_64: "", sample_rate: rate, commit: true },
      ]);
    },
  );

  it.each(["server-vad", "auto"])("rejects unsupported configured commit strategy %s", (value) => {
    expect(() =>
      provider.resolveConfig?.({ cfg: {}, rawConfig: { commitStrategy: value } }),
    ).toThrow(`Invalid ElevenLabs realtime transcription commit strategy: ${value}`);
  });

  it("closes the socket after delivering the final commit on shutdown", async () => {
    const onTranscript = vi.fn();
    const onClose = vi.fn();
    const { session, chunks, wss } = await createSession([], { onTranscript, onClose });
    await session.connect();
    session.close();
    await vi.waitFor(() =>
      expect(chunks).toContainEqual(expect.objectContaining({ commit: true })),
    );
    for (const socket of wss.clients) {
      socket.send(JSON.stringify(committed));
    }
    await vi.waitFor(() => expect(wss.clients.size).toBe(0));
    expect(onTranscript).toHaveBeenCalledWith(committed.text);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("drains the manual pause commit and its timestamp echo before the stop commit", async () => {
    const onTranscript = vi.fn();
    const { session, chunks, wss } = await createSession([], {
      providerConfig: { commitStrategy: "manual" },
      onTranscript,
    });
    await session.connect();
    session.sendAudio(Buffer.alloc(800, 0x20));
    session.sendAudio(Buffer.alloc(6400, 0xff));
    session.sendAudio(Buffer.alloc(800, 0x20));
    session.close();
    await vi.waitFor(() => expect(chunks.filter((chunk) => chunk.commit)).toHaveLength(2));
    for (const socket of wss.clients) {
      for (const event of [committed, timestamped, committedNo]) {
        socket.send(JSON.stringify(event));
      }
    }
    await vi.waitFor(() => expect(wss.clients.size).toBe(0));
    expect(onTranscript.mock.calls).toEqual([["yes"], ["no"]]);
  });

  it.each([
    {
      name: "saved ID",
      rawConfig: { modelId: "scribe_v3_live", model: "scribe_v2_realtime" },
      requestedModel: undefined,
      expected: "scribe_v3_live",
    },
    {
      name: "requested ID",
      rawConfig: { modelId: "scribe_v2_realtime", model: "scribe_v3_live" },
      requestedModel: "scribe_v3_live",
      expected: "scribe_v3_live",
    },
    {
      name: "nested settings",
      rawConfig: {
        providers: { elevenlabs: { modelId: "scribe_v3_live" } },
        model: "scribe_v2_realtime",
      },
      requestedModel: "scribe_v2_realtime",
      expected: "scribe_v2_realtime",
    },
  ])(
    "uses the $name selection on both connections",
    async ({ rawConfig, requestedModel, expected }) => {
      const registered = await registeredProvider();
      const providerConfig = registered.resolveConfig?.({ cfg: {}, rawConfig, requestedModel });
      const { session, requests } = await createSession(
        [[], []],
        { providerConfig },
        undefined,
        registered,
      );
      await session.connect();
      await session.connect();
      expect(requests.map((url) => url.searchParams.get("model_id"))).toEqual([expected, expected]);
      expect(providerConfig?.model).toBe(expected);
    },
  );

  it("normalizes nested config and connects with the configured URL params", async () => {
    const elevenlabs = {
      apiKey: "eleven-key",
      model_id: "scribe_v2_realtime",
      audio_format: "ulaw_8000",
      sample_rate: "8000",
      commit_strategy: "vad",
      language: "en",
      vad_silence_threshold_secs: "0.3",
      vad_threshold: "0.9",
      min_speech_duration_ms: "50",
      min_silence_duration_ms: "2000",
    };
    const providerConfig = provider.resolveConfig?.({
      cfg: {},
      rawConfig: { providers: { elevenlabs } },
    });
    expect(providerConfig).toMatchObject({
      apiKey: "eleven-key",
      model: undefined,
      audioFormat: "ulaw_8000",
      sampleRate: 8000,
      commitStrategy: "vad",
      languageCode: "en",
      vadSilenceThresholdSecs: 0.3,
      vadThreshold: 0.9,
      minSpeechDurationMs: 50,
      minSilenceDurationMs: 2000,
    });
    const { session, requests } = await createSession([[]], {
      providerConfig: { ...providerConfig, modelId: "scribe_v2_realtime" },
    });
    await session.connect();

    expect(requests).toHaveLength(1);
    expect(requests[0]?.pathname).toBe("/v1/speech-to-text/realtime");
    expect(requests[0]?.searchParams.get("model_id")).toBe("scribe_v2_realtime");
    expect(requests[0]?.searchParams.get("audio_format")).toBe("ulaw_8000");
    expect(requests[0]?.searchParams.get("commit_strategy")).toBe("vad");
    expect(requests[0]?.searchParams.get("language_code")).toBe("en");
    expect(requests[0]?.searchParams.get("vad_silence_threshold_secs")).toBe("0.3");
    expect(requests[0]?.searchParams.get("vad_threshold")).toBe("0.9");
    expect(requests[0]?.searchParams.get("min_speech_duration_ms")).toBe("50");
    expect(requests[0]?.searchParams.get("min_silence_duration_ms")).toBe("2000");
  });

  it.each([
    ["manual", "ulaw_8000", 8000, 1, 0xff],
    ["manual", "pcm_16000", 16000, 2, 0],
    ["vad", "ulaw_8000", 8000, 1, 0xff],
  ] as const)(
    "segments %s %s audio independently of packet size",
    async (commitStrategy, audioFormat, sampleRate, bytesPerSample, zero) => {
      const { session, chunks } = await createSession([], {
        providerConfig: { commitStrategy, audioFormat, sampleRate },
      });
      await session.connect();
      const speech = Buffer.alloc((sampleRate / 50) * bytesPerSample, 0x20);
      const quiet = Buffer.alloc((sampleRate / 2) * bytesPerSample, zero);
      const frames = [quiet, quiet, speech, quiet, speech, quiet, quiet, quiet, speech];
      for (const frame of frames) {
        session.sendAudio(frame);
      }
      session.close();
      await vi.waitFor(() => expect(chunks).toHaveLength(frames.length + 1));
      expect(chunks.map((chunk) => chunk.commit)).toEqual([
        ...frames.map((_, index) => commitStrategy === "manual" && index === 6),
        true,
      ]);
      expect(chunks.map((chunk) => chunk.audio_base_64)).toEqual([
        ...frames.map((frame) => frame.toString("base64")),
        "",
      ]);
    },
  );

  it.each([false, true])(
    "reports provider errors exactly once (pre-ready: %s)",
    async (preReady) => {
      const message = "rate limit exceeded; retry after account reset";
      const event = preReady
        ? { message_type: "rate_limited", error: message }
        : { message_type: "input_error", message };
      const onError = vi.fn();
      const { session } = await createSession(
        [preReady ? [] : [event]],
        { onError },
        preReady ? event : undefined,
      );
      if (preReady) {
        await expect(session.connect()).rejects.toThrow(message);
      } else {
        await session.connect();
      }
      await vi.waitFor(() =>
        expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message })),
      );
    },
  );

  it.each<[string, (typeof committed)[][], string[][], string[]]>([
    ["adjacent commits", [[committed, committed]], [["yes", "yes"]], []],
    ["one timestamp echo", [[...pair, timestamped]], [["yes", "yes"]], []],
    ["timestamp-only repeats", [[timestamped, timestamped]], [["yes", "yes"]], []],
    ["differing timestamp text", [[committed, timestampedNo]], [["yes", "no"]], []],
    [
      "delayed echoes across partials",
      [[committed, partial("next turn"), timestamped, ...pair]],
      [["yes", "yes"]],
      ["next turn"],
    ],
    [
      "alternating commits",
      [[...pair, committedNo, timestampedNo, ...pair]],
      [["yes", "no", "yes"]],
      [],
    ],
    ["replacement session", [[committed], [timestamped]], [["yes"], ["yes", "yes"]], []],
  ])("preserves %s", async (_name, connections, transcripts, partials) => {
    const onPartial = vi.fn();
    const onTranscript = vi.fn();
    const { session } = await createSession(
      connections.map((events, i) => [...events, partial(String(i))]),
      { onPartial, onTranscript },
    );
    for (let i = 0; i < connections.length; i++) {
      onPartial.mockClear();
      await session.connect();
      await vi.waitFor(() => expect(onPartial).toHaveBeenCalledWith(String(i)));
      expect(onPartial.mock.calls.map(([text]) => text)).toEqual([...partials, String(i)]);
      expect(onTranscript.mock.calls.map(([text]) => text)).toEqual(transcripts[i]);
    }
  });

  it.each([
    ["a key saved for ElevenLabs", "", null, "", "saved-key"],
    ["the Voice Call key before a saved one", "config-key", null, "", "config-key"],
    ["ELEVENLABS_API_KEY before a saved one", "", "env-key", "", "env-key"],
    ["XI_API_KEY before a saved one", "", null, "xi-key", "xi-key"],
  ])("connects with %s", async (_name, apiKey, envKey, xiKey, expected) => {
    resolveApiKeyMock.mockReturnValue(envKey);
    vi.stubEnv("XI_API_KEY", xiKey);
    savedKey.mockResolvedValue("saved-key");

    const readiness = { cfg: {}, providerConfig: { apiKey } };
    expect(await provider.isConfiguredAsync?.(readiness)).toBe(expected !== "saved-key");
    expect(await provider.isConfiguredAsync?.({ ...readiness, selectedExplicitly: true })).toBe(
      true,
    );
    const { session, apiKeys } = await createSession([], { cfg: {}, providerConfig: { apiKey } });
    await session.connect();
    expect(apiKeys).toEqual([expected]);
    const lookup = { provider: "elevenlabs", cfg: {}, profileTypes: ["api_key"] };
    expect(savedKey.mock.calls).toEqual(expected === "saved-key" ? [[lookup], [lookup]] : []);
  });

  it("rejects whitespace-only environment keys when connecting", async () => {
    resolveApiKeyMock.mockReturnValue(null);
    vi.stubEnv("ELEVENLABS_API_KEY", "");
    vi.stubEnv("XI_API_KEY", "   ");

    expect(await provider.isConfiguredAsync?.({ cfg: {}, providerConfig: {} })).toBe(false);
    const session = provider.createSession({ providerConfig: {} });
    await expect(session.connect()).rejects.toThrow("ElevenLabs API key missing");
    session.close();
  });
});
