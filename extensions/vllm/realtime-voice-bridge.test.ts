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
