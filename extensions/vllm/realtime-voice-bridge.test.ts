import { once } from "node:events";
import { rawDataToString } from "openclaw/plugin-sdk/realtime-voice-provider";
import { WebSocketServer } from "openclaw/plugin-sdk/websocket-runtime";
import { expect, it, vi } from "vitest";
import { vllmOmniRealtimeVoiceProvider } from "./realtime-voice-provider.js";

const cases = [
  {
    name: "primes Haru and forwards mic chunks unchanged when framing is unset",
    primeSamples: 3200,
    frameSamples: undefined,
    mic: [0, 64, 0, 0],
    expectedMicFrames: [[-1], [0.5, 0]],
  },
  {
    name: "joins and splits mic chunks for a strict fixed-frame endpoint",
    primeSamples: 2,
    frameSamples: 2,
    mic: [0, 64, 0, 0, 0, 192, 0, 32, 0, 224, 0, 16],
    expectedMicFrames: [
      [-1, 0.5],
      [0, -0.5],
      [0.25, -0.25],
    ],
  },
];

it.each(cases)("$name", async ({ primeSamples, frameSamples, mic, expectedMicFrames }) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected a bound Realtime test port");
  }
  const received: { type: string; audio?: string; format?: string; sample_rate_hz?: number }[] = [];
  const playback = Buffer.from([0, 32, 0, 224]);
  const rejectedSizes: number[] = [];
  let connection: { url?: string; authorization?: string } | undefined;
  server.on("connection", (peer, request) => {
    connection = { url: request.url, authorization: request.headers.authorization };
    peer.on("message", (data) => {
      const event = JSON.parse(rawDataToString(data));
      received.push(event);
      if (event.type === "session.update") {
        peer.send(JSON.stringify({ type: "session.created" }));
        return;
      }
      const samples = Buffer.from(event.audio ?? "", "base64").length / 4;
      if (frameSamples && samples !== frameSamples) {
        rejectedSizes.push(samples);
        peer.send(JSON.stringify({ type: "error" }));
      } else if (received.length === expectedMicFrames.length + 2) {
        peer.send(
          JSON.stringify({
            type: "response.output_audio.delta",
            delta: playback.toString("base64"),
          }),
        );
      }
    });
  });
  const onAudio = vi.fn();
  const onError = vi.fn();
  const bridge = vllmOmniRealtimeVoiceProvider.createBridge({
    cfg: {},
    providerConfig: {
      baseUrl: "ws://127.0.0.1:" + address.port + "/v1/realtime",
      model: "higurashi-ai/Haru-4B",
      audio: {
        input: { encoding: "pcm_f32le", primeSilenceSamples: primeSamples, frameSamples },
      },
    },
    onAudio,
    onError,
    onClearAudio: vi.fn(),
  });
  try {
    bridge.sendAudio(Buffer.from([0, 128]));
    await bridge.connect();
    bridge.sendAudio(Buffer.from(mic));
    await vi.waitFor(() =>
      expect(onAudio.mock.calls.length + onError.mock.calls.length).toBeGreaterThan(0),
    );
    expect(rejectedSizes).toEqual([]);
    expect(onError).not.toHaveBeenCalled();
    expect(onAudio).toHaveBeenCalledWith(playback, undefined);
    expect(connection).toEqual({
      url: "/v1/realtime?duplex=1&autostart=0",
      authorization: undefined,
    });
    expect(received[0]).toMatchObject({
      type: "session.update",
      session: {
        model: "higurashi-ai/Haru-4B",
        input_audio_format: "pcm_f32le",
        audio: { output: { format: { type: "pcm16", rate: 24000 } } },
        turn_detection: null,
      },
    });
    const appends = received.slice(1);
    expect(appends).toEqual(
      Array.from({ length: expectedMicFrames.length + 1 }, () =>
        expect.objectContaining({
          type: "input_audio_buffer.append",
          format: "pcm_f32le",
          sample_rate_hz: 24000,
        }),
      ),
    );
    const [primer, ...frames] = appends.map((event) => Buffer.from(event.audio ?? "", "base64"));
    expect(primer).toEqual(Buffer.alloc(primeSamples * 4));
    expect(
      frames.map((frame) =>
        Array.from({ length: frame.length / 4 }, (_, index) => frame.readFloatLE(index * 4)),
      ),
    ).toEqual(expectedMicFrames);
  } finally {
    await bridge.close();
    for (const peer of server.clients) {
      peer.terminate();
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
});

it.each([
  {
    name: "profile audio defaults and native no-VAD policy",
    config: {},
    connectTimeoutMs: undefined,
    inputRate: 24000,
    outputEncoding: "pcm16",
    outputRate: 24000,
    turnDetection: null,
  },
  {
    name: "explicit PCM rates and server VAD",
    connectTimeoutMs: 42_000,
    config: {
      turnDetection: "server-vad",
      audio: {
        input: { encoding: "pcm16", sampleRateHz: 8000 },
        output: { encoding: "pcm16", sampleRateHz: 48000 },
      },
    },
    inputRate: 8000,
    outputEncoding: "pcm16",
    outputRate: 48000,
    turnDetection: { type: "server_vad" },
  },
  {
    name: "explicit mu-law output with its native 8 kHz rate",
    connectTimeoutMs: 5_000,
    config: { audio: { output: { encoding: "g711_ulaw" } } },
    inputRate: 24000,
    outputEncoding: "g711_ulaw",
    outputRate: 8000,
    turnDetection: null,
  },
])("preserves $name through the public bridge", async (fixture) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected a bound Realtime test port");
  }
  const received: { type: string; audio?: string }[] = [];
  const mic = Buffer.alloc(960);
  const playback =
    fixture.outputEncoding === "g711_ulaw" ? Buffer.alloc(160, 255) : Buffer.alloc(960);
  server.on("connection", (peer) => {
    peer.on("message", (data) => {
      const event = JSON.parse(rawDataToString(data));
      received.push(event);
      if (event.type === "session.update") {
        peer.send(JSON.stringify({ type: "session.created" }));
      } else if (event.type === "input_audio_buffer.append") {
        peer.send(
          JSON.stringify({
            type: "response.output_audio.delta",
            delta: playback.toString("base64"),
          }),
        );
        peer.send(JSON.stringify({ type: "response.output_audio.done" }));
      }
    });
  });
  const config = structuredClone(fixture.config);
  const onAudio = vi.fn<(audio: Buffer) => void>();
  const onError = vi.fn();
  const bridge = vllmOmniRealtimeVoiceProvider.createBridge({
    cfg: {
      timeouts: fixture.connectTimeoutMs
        ? { "plugin.vllm.realtime-connect": fixture.connectTimeoutMs }
        : {},
    },
    providerConfig: {
      ...config,
      baseUrl: `ws://127.0.0.1:${address.port}/v1/realtime`,
      model: "fixture-model",
    },
    onAudio,
    onError,
    onClearAudio: vi.fn(),
  });
  const timer = vi.spyOn(globalThis, "setTimeout");
  try {
    await bridge.connect();
    expect(timer).toHaveBeenCalledWith(expect.any(Function), fixture.connectTimeoutMs ?? 10_000);
    bridge.sendAudio(mic);
    await vi.waitFor(() => expect(onAudio).toHaveBeenCalled());
    expect(onError).not.toHaveBeenCalled();
    expect(received[0]).toEqual({
      type: "session.update",
      session: {
        model: "fixture-model",
        modalities: ["audio", "text"],
        input_audio_format: "pcm16",
        audio: {
          input: { sample_rate_hz: fixture.inputRate },
          output: { format: { type: fixture.outputEncoding, rate: fixture.outputRate } },
        },
        turn_detection: fixture.turnDetection,
      },
    });
    expect(received[1]).toMatchObject({
      type: "input_audio_buffer.append",
      format: "pcm16",
      sample_rate_hz: fixture.inputRate,
    });
    const appended = Buffer.from(received[1]?.audio ?? "", "base64");
    expect(appended.length).toBeGreaterThan(0);
    expect(appended).toEqual(Buffer.alloc(appended.length));
    for (const [audio] of onAudio.mock.calls) {
      expect(audio).toEqual(Buffer.alloc(audio.length));
    }
    if (fixture.inputRate === 24000) {
      expect(appended).toEqual(mic);
    }
    if (fixture.outputRate === 24000) {
      expect(onAudio).toHaveBeenCalledExactlyOnceWith(playback, undefined);
    }
    expect(config).toEqual(fixture.config);
  } finally {
    timer.mockRestore();
    await bridge.close();
    for (const peer of server.clients) {
      peer.terminate();
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
});
