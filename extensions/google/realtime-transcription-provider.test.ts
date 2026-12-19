import type {
  RealtimeTranscriptionWebSocketSessionOptions,
  RealtimeTranscriptionWebSocketTransport,
} from "openclaw/plugin-sdk/realtime-transcription-session";
import { afterEach, expect, it, vi } from "vitest";
import { buildGoogleRealtimeTranscriptionProvider } from "./realtime-transcription-provider-factory.js";

type Event = Parameters<NonNullable<RealtimeTranscriptionWebSocketSessionOptions["onMessage"]>>[0];

const savedKey = vi.fn<(lookup: object) => Promise<string | undefined>>();
let lastOptions: RealtimeTranscriptionWebSocketSessionOptions | undefined;
const provider = buildGoogleRealtimeTranscriptionProvider({
  createRealtimeTranscriptionWebSocketSession: (sessionOptions) => {
    lastOptions = sessionOptions as RealtimeTranscriptionWebSocketSessionOptions;
    return {
      connect: async () => {},
      sendAudio: () => {},
      close: () => {},
      isConnected: () => true,
    };
  },
  isProviderAuthProfileConfiguredAsync: async (lookup) => (await savedKey(lookup)) !== undefined,
  resolveProviderAuthProfileApiKey: savedKey,
});

function createScenario(providerConfig: Record<string, unknown> = { apiKey: "fixture-key" }) {
  const callbacks = {
    onPartial: vi.fn(),
    onTranscript: vi.fn(),
    onSpeechStart: vi.fn(),
    onError: vi.fn<(error: Error) => void>(),
  };
  provider.createSession({ cfg: {}, providerConfig, ...callbacks });
  const sessionOptions = lastOptions!;
  const sent: unknown[] = [];
  let ready = false;
  const transportMocks = {
    closeNow: vi.fn<RealtimeTranscriptionWebSocketTransport["closeNow"]>(),
    failConnect: vi.fn<RealtimeTranscriptionWebSocketTransport["failConnect"]>(),
    markReady: vi.fn(() => {
      ready = true;
    }),
  };
  const transport: RealtimeTranscriptionWebSocketTransport = {
    ...transportMocks,
    callbacks,
    isOpen: () => true,
    isReady: () => ready,
    sendBinary: () => true,
    sendJson: (payload: unknown) => sent.push(payload) > 0,
  };
  const receive = (...events: Event[]) => {
    for (const event of events) {
      sessionOptions.onMessage?.(event, transport);
    }
  };
  return { ...callbacks, ...transportMocks, options: sessionOptions, transport, sent, receive };
}

const interim = (text: string) => ({ serverContent: { interimInputTranscription: { text } } });
const final = (text: string) => ({ serverContent: { inputTranscription: { text } } });
const activity = (type: string) => ({ voiceActivity: { type } });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  savedKey.mockReset();
  lastOptions = undefined;
});

it("asks Gemini Live for input transcription and is ready on setupComplete", async () => {
  const { options, transport, markReady, sent, receive } = createScenario({
    providers: { google: { apiKey: "fixture-key", model: "models/gemini-transcribe-live-1" } },
  });
  expect(options.url).toMatch(/^wss:\/\/generativelanguage\.googleapis\.com\/ws\//);
  expect(await (options.headers as () => Promise<object>)()).toEqual({
    "x-goog-api-key": "fixture-key",
  });
  options.onOpen?.(transport);
  expect(sent).toEqual([
    { setup: { model: "models/gemini-transcribe-live-1", inputAudioTranscription: {} } },
  ]);
  expect(markReady).not.toHaveBeenCalled();
  receive({ setupComplete: {} });
  expect(markReady).toHaveBeenCalledOnce();
});

it("normalizes a model configured in nested Google settings", () => {
  expect(
    provider.resolveConfig?.({
      cfg: {},
      rawConfig: { providers: { google: { model: "models/gemini-transcribe-live-1" } } },
    })?.model,
  ).toBe("gemini-transcribe-live-1");
});

it("rejects conversational models before opening a transcription socket", async () => {
  const { options } = createScenario({ apiKey: "fixture-key", model: "gemini-live-1" });
  await expect((options.headers as () => Promise<object>)()).rejects.toThrow(
    "Google streaming transcription requires gemini-transcribe-live-1",
  );
});

it("sends relay mu-law as 8 kHz PCM16", () => {
  const { options, transport, sent } = createScenario();
  options.sendAudio(Buffer.from([0xff, 0x7f, 0x00, 0x80]), transport);
  const audio = (sent[0] as { realtimeInput: { audio: { mimeType: string; data: string } } })
    .realtimeInput.audio;
  expect(audio.mimeType).toBe("audio/pcm;rate=8000");
  const pcm = Buffer.from(audio.data, "base64");
  expect([0, 2, 4, 6].map((offset) => pcm.readInt16LE(offset))).toEqual([0, 0, -32124, 32124]);
});

it("signals speech from the raw Gemini frame before the first partial", () => {
  const { onSpeechStart, onPartial, onTranscript, receive } = createScenario();
  receive({ serverContent: {}, voiceActivity: { type: "ACTIVITY_START" } });
  expect(onSpeechStart).toHaveBeenCalledOnce();
  expect(onPartial).not.toHaveBeenCalled();
  expect(onTranscript).not.toHaveBeenCalled();
});

it("keeps interim speech partial across voice activity changes", () => {
  const { onPartial, onTranscript, onSpeechStart, receive } = createScenario();
  receive(
    activity("ACTIVITY_START"),
    interim("Allume la"),
    interim("Allume la lumière du"),
    final("Allume la lumière du salon."),
    activity("ACTIVITY_END"),
    activity("ACTIVITY_START"),
    interim("Merci"),
    activity("ACTIVITY_END"),
  );
  expect(onSpeechStart).toHaveBeenCalledTimes(2);
  expect(onPartial.mock.calls).toEqual([["Allume la"], ["Allume la lumière du"], ["Merci"]]);
  expect(onTranscript.mock.calls).toEqual([["Allume la lumière du salon."]]);
  receive(final("Merci beaucoup."));
  expect(onTranscript).toHaveBeenLastCalledWith("Merci beaucoup.");
});

it("delivers each final segment even without voice activity events", () => {
  const { onTranscript, receive } = createScenario();
  receive(final(" Yes. "), final("Yes."), final("  "));
  expect(onTranscript.mock.calls).toEqual([["Yes."], ["Yes."]]);
});

it("reports an interrupted utterance once on reconnect without promoting a partial", () => {
  const { options, transport, onTranscript, onError, receive } = createScenario();
  receive(interim("Allume la"));
  options.onOpen?.(transport);
  expect(onError).toHaveBeenCalledOnce();
  options.onOpen?.(transport);
  expect(onError).toHaveBeenCalledOnce();
  expect(onTranscript).not.toHaveBeenCalled();
});

it("drains every confirmed utterance when the caller stops mid-sentence", () => {
  vi.useFakeTimers();
  const { options, transport, closeNow, sent, onTranscript, receive } = createScenario();
  receive({ setupComplete: {} }, activity("ACTIVITY_START"), interim("Allume la"));
  options.onClose?.(transport);
  expect(sent.at(-1)).toEqual({ realtimeInput: { audioStreamEnd: true } });
  expect(closeNow).not.toHaveBeenCalled();
  receive(activity("ACTIVITY_END"));
  expect(closeNow).not.toHaveBeenCalled();
  receive(final("Allume la lumière."));
  expect(closeNow).not.toHaveBeenCalled();
  receive(final("Merci."));
  expect(onTranscript.mock.calls).toEqual([["Allume la lumière."], ["Merci."]]);
  vi.advanceTimersByTime(2_500);
  expect(closeNow).toHaveBeenCalledOnce();
});

it("reports unfinished speech at the drain deadline if the socket has already closed", () => {
  vi.useFakeTimers();
  const { options, transport, receive, onError, onTranscript } = createScenario();
  receive({ setupComplete: {} }, activity("ACTIVITY_START"), interim("Wait"));
  options.onClose?.(transport);
  transport.isOpen = () => false;
  vi.advanceTimersByTime(2_499);
  expect(onError).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(onError).toHaveBeenCalledOnce();
  expect(onTranscript).not.toHaveBeenCalled();
});

it("reports a missing second confirmation instead of silently completing", () => {
  vi.useFakeTimers();
  const { options, transport, closeNow, receive, onTranscript, onError } = createScenario();
  receive(
    { setupComplete: {} },
    activity("ACTIVITY_START"),
    activity("ACTIVITY_END"),
    activity("ACTIVITY_START"),
  );
  options.onClose?.(transport);
  receive(final("First."), interim("Second"));
  vi.advanceTimersByTime(2_500);
  expect(onTranscript).toHaveBeenCalledExactlyOnceWith("First.");
  expect(onError).toHaveBeenCalledOnce();
  expect(closeNow).toHaveBeenCalledOnce();
});

it("closes without a transcript when Gemini never confirms an interim result", () => {
  vi.useFakeTimers();
  const { options, transport, closeNow, onTranscript, onError, receive } = createScenario();
  receive(interim("Allume la"));
  options.onClose?.(transport);
  vi.advanceTimersByTime(2_500);
  expect(onTranscript).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledOnce();
  expect(closeNow).toHaveBeenCalledOnce();
});

it("reports a drain error after the shared transport clears readiness", () => {
  vi.useFakeTimers();
  const { options, transport, closeNow, failConnect, receive, onError, onTranscript } =
    createScenario();
  receive({ setupComplete: {} }, interim("Allume la"));
  transport.isReady = () => false;
  options.onClose?.(transport);
  receive({ error: { message: "finalization failed" } });
  expect(onError).toHaveBeenCalledExactlyOnceWith(new Error("finalization failed"));
  expect(failConnect).not.toHaveBeenCalled();
  expect(onTranscript).not.toHaveBeenCalled();
  vi.runAllTimers();
  expect(closeNow).toHaveBeenCalledOnce();
});

it("fails the connection on a setup error and reports later errors", () => {
  const { failConnect, onError, receive } = createScenario();
  receive({ error: { message: "model not found" } });
  expect(failConnect).toHaveBeenCalledExactlyOnceWith(new Error("model not found"));
  receive({ setupComplete: {} }, { error: { message: "quota exceeded" } });
  expect(onError).toHaveBeenCalledExactlyOnceWith(new Error("quota exceeded"));
});

it.each([
  ["the Voice Call key", { apiKey: "config-key" }, "", "config-key"],
  ["GEMINI_API_KEY", {}, "env-key", "env-key"],
  ["a key saved for Google", {}, "", "saved-key"],
])("connects with %s", async (_name, providerConfig, envKey, apiKey) => {
  vi.stubEnv("GEMINI_API_KEY", envKey);
  vi.stubEnv("GOOGLE_API_KEY", "");
  savedKey.mockResolvedValue("saved-key");
  expect(await provider.isConfiguredAsync?.({ cfg: {}, providerConfig })).toBe(
    apiKey !== "saved-key",
  );
  expect(
    await provider.isConfiguredAsync?.({ cfg: {}, providerConfig, selectedExplicitly: true }),
  ).toBe(true);
  const { options } = createScenario(providerConfig);
  expect(await (options.headers as () => Promise<object>)()).toEqual({
    "x-goog-api-key": apiKey,
  });
});

it("reports a missing key when connecting", async () => {
  vi.stubEnv("GEMINI_API_KEY", "");
  vi.stubEnv("GOOGLE_API_KEY", "");
  expect(await provider.isConfiguredAsync?.({ cfg: {}, providerConfig: {} })).toBe(false);
  const { options } = createScenario({});
  await expect((options.headers as () => Promise<object>)()).rejects.toThrow("Set GEMINI_API_KEY");
});
