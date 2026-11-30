import { once } from "node:events";
import { rawDataToString } from "openclaw/plugin-sdk/realtime-voice-provider";
import { WebSocketServer } from "openclaw/plugin-sdk/websocket-runtime";
import { expect, it, vi } from "vitest";
import { vllmOmniRealtimeVoiceProvider } from "./realtime-voice-provider.js";

it("starts on session.created, primes Haru before queued mic audio, and returns PCM16 unchanged", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected a bound Realtime test port");
  }
  const received: { type: string; audio?: string; format?: string; sample_rate_hz?: number }[] = [];
  const playback = Buffer.from([0, 32, 0, 224]);
  let connection: { url?: string; authorization?: string } | undefined;
  server.on("connection", (peer, request) => {
    connection = { url: request.url, authorization: request.headers.authorization };
    peer.on("message", (data) => {
      const event = JSON.parse(rawDataToString(data));
      received.push(event);
      if (event.type === "session.update") {
        peer.send(JSON.stringify({ type: "session.created" }));
      } else if (received.length === 4) {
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
  const bridge = vllmOmniRealtimeVoiceProvider.createBridge({
    cfg: {},
    providerConfig: {
      baseUrl: "ws://127.0.0.1:" + address.port + "/v1/realtime",
      model: "higurashi-ai/Haru-4B",
      audio: { input: { encoding: "pcm_f32le", primeSilenceSamples: 3200 } },
    },
    onAudio,
    onClearAudio: vi.fn(),
  });
  try {
    bridge.sendAudio(Buffer.from([0, 128]));
    await bridge.connect();
    bridge.sendAudio(Buffer.from([0, 64, 0, 0]));
    await vi.waitFor(() => expect(onAudio).toHaveBeenCalledWith(playback, undefined));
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
      Array.from({ length: 3 }, () =>
        expect.objectContaining({
          type: "input_audio_buffer.append",
          format: "pcm_f32le",
          sample_rate_hz: 24000,
        }),
      ),
    );
    const frames = appends.map((event) => Buffer.from(event.audio ?? "", "base64"));
    expect(frames[0]).toEqual(Buffer.alloc(3200 * 4));
    expect(frames[1]?.readFloatLE(0)).toBe(-1);
    expect(frames[2]?.readFloatLE(0)).toBe(0.5);
    expect(frames[2]?.readFloatLE(4)).toBe(0);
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
