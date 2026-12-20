import {
  registerProviderPlugin,
  requireRegisteredProvider,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, it, vi } from "vitest";
import { createSocketServer } from "./websocket.test-support.js";

async function listenParams(overrides: Record<string, unknown>) {
  const { default: plugin } = await import("./index.js");
  const { realtimeTranscriptionProviders } = await registerProviderPlugin({
    plugin,
    id: "deepgram",
    name: "Deepgram Media Understanding",
  });
  const provider = requireRegisteredProvider(realtimeTranscriptionProviders, "deepgram");
  expect(provider.aliases).toEqual(["deepgram-realtime", "nova-3-streaming"]);
  const { baseUrl, requests } = await createSocketServer((socket) => {
    socket.once("message", () => {
      socket.send(JSON.stringify({ type: "Results", from_finalize: true }));
    });
  });
  const deepgram = { apiKey: "fixture-key", baseUrl, ...overrides };
  const providerConfig = provider.resolveConfig?.({
    cfg: {},
    rawConfig: { providers: { deepgram } },
  });
  if (providerConfig?.baseUrl !== baseUrl) {
    throw new Error("Deepgram did not resolve the loopback endpoint");
  }
  const onClose = vi.fn();
  const session = provider.createSession({ providerConfig, onClose });
  try {
    await session.connect();
  } finally {
    session.close();
  }
  await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(requests).toHaveLength(1);
  const { url, headers } = requests[0]!;
  expect(url.pathname).toBe("/v1/listen");
  expect(headers.authorization).toBe("Token fixture-key");
  return url.searchParams;
}

it.each([
  [{}, "800", "1000"],
  [{ endpointingMs: 0, endpointing: 1500, silenceDurationMs: 2500 }, "0", "1000"],
  [{ endpointing: "1250", silenceDurationMs: 2500 }, "1250", "1250"],
  [{ silenceDurationMs: 5000 }, "5000", "5000"],
  [{ endpointingMs: 5001 }, "5001", null],
  [{ interim_results: false }, "800", null],
] as const)("sends Deepgram endpointing for %j", async (overrides, endpointing, gap) => {
  const query = await listenParams(overrides);
  expect(query.getAll("endpointing")).toEqual([endpointing]);
  expect(query.get("utterance_end_ms")).toBe(gap);
  expect(query.get("interim_results")).toBe("interim_results" in overrides ? "false" : "true");
  expect(query.get("model")).toBe("nova-3");
  expect(query.get("encoding")).toBe("mulaw");
  expect(query.get("sample_rate")).toBe("8000");
  expect(query.get("channels")).toBe("1");
  expect(query.has("language")).toBe(false);
});

it.each([
  [{ sample_rate: "24000" }, "mulaw", "24000"],
  [{ encoding: "pcm_s16le" }, "linear16", "8000"],
  [{ sampleRate: 0, sample_rate: "16000", encoding: "g711_alaw" }, "alaw", "0"],
] as const)("keeps audio overrides independent for %j", async (overrides, encoding, rate) => {
  const query = await listenParams(overrides);
  expect(query.get("encoding")).toBe(encoding);
  expect(query.get("sample_rate")).toBe(rate);
  expect(query.get("channels")).toBe("1");
});

it("reads the streaming profile when preparing the Deepgram WebSocket request", async () => {
  vi.resetModules();
  vi.doMock("./model-profiles/realtime-transcription.generated.js", async (importOriginal) => {
    const actual =
      await importOriginal<typeof import("./model-profiles/realtime-transcription.generated.js")>();
    const defaults = actual.DEEPGRAM_REALTIME_TRANSCRIPTION_DEFAULTS;
    return {
      ...actual,
      DEEPGRAM_REALTIME_TRANSCRIPTION_DEFAULTS: {
        ...defaults,
        inputAudio: { encoding: "g711_alaw", sampleRateHz: 16000, channels: 2 },
        segmentation: { ...defaults.segmentation, endpointingMs: 1450 },
      },
    };
  });
  try {
    const changed = await listenParams({});
    expect(changed.get("encoding")).toBe("alaw");
    expect(changed.get("sample_rate")).toBe("16000");
    expect(changed.get("channels")).toBe("2");
    expect(changed.get("endpointing")).toBe("1450");
    expect(changed.get("utterance_end_ms")).toBe("1450");
    const explicit = await listenParams({ endpointingMs: 0 });
    expect(explicit.get("endpointing")).toBe("0");
    expect(explicit.get("utterance_end_ms")).toBe("1000");
  } finally {
    vi.doUnmock("./model-profiles/realtime-transcription.generated.js");
    vi.resetModules();
  }
});
