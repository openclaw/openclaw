import { expectDefined } from "@openclaw/normalization-core";
import type { SpeechSynthesisRequest } from "openclaw/plugin-sdk/speech-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildOpenAISpeechProvider } from "./speech-provider.js";

const Socket = await vi.hoisted(async () => {
  const { createTranscriptionMockWebSocket } =
    await import("./realtime-transcription-socket.test-support.js");
  return createTranscriptionMockWebSocket();
});

const runCommandBuffered = vi.hoisted(() =>
  vi.fn<typeof import("openclaw/plugin-sdk/process-runtime").runCommandBuffered>(),
);

// mock-isolation: exercise the speech provider without a paid connection or host encoders.
vi.mock("openclaw/plugin-sdk/provider-http", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/provider-http")>()),
  openProviderWebSocket: async ({
    url,
    headers,
  }: {
    url: string;
    headers: Record<string, string>;
  }) => new Socket(url, { headers }),
}));
vi.mock("openclaw/plugin-sdk/media-ffmpeg", () => ({ resolveFfmpegBin: () => "/usr/bin/ffmpeg" }));
vi.mock("openclaw/plugin-sdk/process-runtime", () => ({ runCommandBuffered }));

const model = "gpt-realtime-2.1-mini";
const provider = buildOpenAISpeechProvider();
const request: SpeechSynthesisRequest = {
  text: "请读出这一句。",
  cfg: {},
  providerConfig: { apiKey: "test-key", model, voice: "marin", instructions: "Speak calmly." },
  target: "telephony",
  timeoutMs: 5000,
};
const delta = { type: "response.output_audio.delta", delta: "AQI=" };
const done = { type: "response.done", response: { status: "completed" } };

const encoded = {
  stdout: Buffer.from("encoded"),
  stderr: Buffer.alloc(0),
  code: 0,
  signal: null,
  killed: false,
  termination: "exit",
} as const;

function respond(...events: unknown[]) {
  Socket.onCreated = (socket) =>
    setImmediate(() => {
      socket.emit("open");
      for (const event of events) {
        socket.emit("message", Buffer.from(JSON.stringify(event)));
      }
      socket.close();
    });
}

describe("OpenAI Realtime speech", () => {
  beforeEach(() => {
    vi.stubEnv("OPENAI_TTS_BASE_URL", "");
  });
  afterEach(() => {
    Socket.onCreated = undefined;
    Socket.instances.length = 0;
    runCommandBuffered.mockReset();
    vi.unstubAllEnvs();
  });

  it("reads only the supplied text and joins completed PCM in order", async () => {
    respond(delta, { ...delta, delta: "AwQ=" }, done);
    await expect(provider.synthesizeTelephony!(request)).resolves.toEqual({
      audioBuffer: Buffer.from([1, 2, 3, 4]),
      outputFormat: "pcm",
      sampleRate: 24000,
    });
    const socket = expectDefined(Socket.instances[0], "speech socket");
    expect(socket.url).toBe(`wss://api.openai.com/v1/realtime?model=${model}`);
    expect(socket.headers?.Authorization).toBe("Bearer test-key");
    expect(socket.sent).toHaveLength(1);
    expect(JSON.parse(expectDefined(socket.sent[0], "response.create payload"))).toEqual({
      type: "response.create",
      response: {
        output_modalities: ["audio"],
        audio: { output: { format: { type: "audio/pcm", rate: 24000 }, voice: "marin" } },
        instructions: expect.stringContaining("Speak calmly."),
        input: [
          { type: "message", role: "user", content: [{ type: "input_text", text: request.text }] },
        ],
      },
    });
  });

  it.each([
    ["voice-note", undefined, "opus", "ogg"],
    ["audio-file", undefined, "mp3", "mp3"],
    ["audio-file", "wav", "wav", "wav"],
  ] as const)(
    "encodes %s with responseFormat %s after completion",
    async (target, responseFormat, format, muxer) => {
      respond(delta, done);
      runCommandBuffered.mockResolvedValue(encoded);
      const result = await provider.synthesize({
        ...request,
        target,
        providerConfig: { ...request.providerConfig, responseFormat },
      });
      expect(result).toMatchObject({
        audioBuffer: encoded.stdout,
        outputFormat: format,
        voiceCompatible: target === "voice-note",
      });
      expect(runCommandBuffered).toHaveBeenCalledWith(
        expect.arrayContaining(["-f", muxer, "pipe:1"]),
        expect.objectContaining({ input: Buffer.from([1, 2]), terminateOnOutputError: true }),
      );
    },
  );

  it("returns a completed stream and applies speed locally", async () => {
    respond(delta, done);
    runCommandBuffered.mockResolvedValue(encoded);
    const stream = await provider.streamSynthesize!({
      ...request,
      target: "voice-note",
      providerOverrides: { speed: 0.25 },
    });
    try {
      expect(stream.outputFormat).toBe("opus");
      expect(Buffer.from(await new Response(stream.audioStream).arrayBuffer())).toEqual(
        encoded.stdout,
      );
      expect(runCommandBuffered.mock.calls[0]?.[0]).toContain("atempo=0.5,atempo=0.5");
    } finally {
      await stream.release?.();
    }
  });

  it("rejects partial encoder output on failure", async () => {
    respond(delta, done);
    runCommandBuffered.mockResolvedValue({ ...encoded, code: 1 });
    await expect(provider.synthesize({ ...request, target: "audio-file" })).rejects.toThrow(
      /FFmpeg/,
    );
  });

  it("discards failed stream output before starting the encoder", async () => {
    respond(delta, { type: "error" });
    await expect(provider.streamSynthesize!({ ...request, target: "voice-note" })).rejects.toThrow(
      /rejected/,
    );
    expect(runCommandBuffered).not.toHaveBeenCalled();
  });

  it("offers only Realtime voices and rejects unsupported settings before connecting", async () => {
    const voices = await provider.listVoices!({ providerConfig: request.providerConfig });
    expect(voices.map(({ id }) => id)).toContain("marin");
    expect(voices.map(({ id }) => id)).not.toContain("nova");
    await expect(
      provider.synthesizeTelephony!({ ...request, providerOverrides: { voice: "nova" } }),
    ).rejects.toThrow(/voice/);
    await expect(
      provider.synthesizeTelephony!({
        ...request,
        providerConfig: { ...request.providerConfig, extraBody: { speed: 1 } },
      }),
    ).rejects.toThrow(/extraBody/);
    expect(Socket.instances).toHaveLength(0);
  });

  it.each([
    ["disconnection", [delta]],
    ["provider error", [delta, { type: "error", error: { message: "private detail" } }, done]],
    ["incomplete output", [delta, { type: "response.done", response: { status: "incomplete" } }]],
    ["empty output", [done]],
    ["invalid base64", [delta, { ...delta, delta: "!!!!" }, done]],
    ["truncated sample", [{ ...delta, delta: "AQ==" }, done]],
  ] as const)("rejects %s without returning partial audio", async (_name, events) => {
    respond(...events);
    await expect(provider.synthesizeTelephony!(request)).rejects.toThrow(
      /^OpenAI Realtime speech(?!.*private detail)/,
    );
  });

  it("enforces the audio budget across deltas", async () => {
    respond(delta, delta, done);
    await expect(
      provider.synthesizeTelephony!({
        ...request,
        cfg: { agents: { defaults: { mediaMaxMb: 3 / 1024 / 1024 } } },
      }),
    ).rejects.toThrow(/exceeds/);
  });

  it("terminates a pending socket on cancellation", async () => {
    const controller = new AbortController();
    Socket.onCreated = () => setImmediate(() => controller.abort());
    await expect(
      provider.synthesizeTelephony!({ ...request, signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(Socket.instances[0]?.closed).toBe(true);
  });

  it("times out while waiting for completion", async () => {
    await expect(
      provider.synthesizeTelephony!({ ...request, timeoutMs: 20 }),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    expect(Socket.instances[0]?.closed).toBe(true);
  });
});
