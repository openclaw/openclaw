import {
  createRequestCaptureJsonFetch,
  installPinnedHostnameTestHooks,
} from "openclaw/plugin-sdk/test-media-understanding";
import { describe, expect, it } from "vitest";
import { buildFishAudioMediaUnderstandingProvider } from "./media-understanding-provider.js";

installPinnedHostnameTestHooks();

const provider = buildFishAudioMediaUnderstandingProvider();

function readForm(init: RequestInit | undefined): FormData {
  const form = init?.body;
  if (!(form instanceof FormData)) {
    throw new Error("expected multipart transcription form");
  }
  return form;
}

function readHeader(init: RequestInit | undefined, name: string): string | null {
  return new Headers(init?.headers).get(name);
}

describe("Fish Audio transcription", () => {
  it("posts the recording to /v1/asr with transcribe-2-pro selected by header", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({
      text: "<|speaker:0|> [sighing] wat een dag",
      duration: 2.1,
      segments: [],
    });

    const result = await provider.transcribeAudio({
      buffer: Buffer.from("audio"),
      fileName: "voice.ogg",
      mime: "audio/ogg",
      apiKey: "fish-key",
      timeoutMs: 1000,
      language: "nl-NL",
      fetchFn,
    });

    // Emotion and vocal-event cues are part of Fish's transcript and stay intact.
    expect(result).toEqual({ text: "[sighing] wat een dag", model: "transcribe-2-pro" });
    const { url, init } = getRequest();
    expect(url).toBe("https://api.fish.audio/v1/asr");
    expect(readHeader(init, "authorization")).toBe("Bearer fish-key");
    expect(readHeader(init, "model")).toBe("transcribe-2-pro");
    const form = readForm(init);
    expect(form.get("audio")).toBeInstanceOf(Blob);
    expect(form.get("file")).toBeNull();
    expect(form.get("model")).toBeNull();
    expect(form.get("language")).toBe("nl");
  });

  it("keeps a configured model and passes provider options as form fields", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({ text: "ok" });

    const result = await provider.transcribeAudio({
      buffer: Buffer.from("audio"),
      fileName: "voice.mp3",
      apiKey: "fish-key",
      timeoutMs: 1000,
      model: "transcribe-1-pro",
      language: "Dutch",
      query: {
        tag_audio_events: false,
        diarize: "false",
        keyterms: ["OpenClaw", "Fish Audio"],
        model: "ignored",
      },
      fetchFn,
    });

    expect(result.model).toBe("transcribe-1-pro");
    const { init } = getRequest();
    expect(readHeader(init, "model")).toBe("transcribe-1-pro");
    const form = readForm(init);
    expect(form.get("tag_audio_events")).toBe("false");
    expect(form.get("diarize")).toBe("false");
    expect(form.getAll("keyterms")).toEqual(["OpenClaw", "Fish Audio"]);
    expect(form.get("model")).toBeNull();
    // A language name is not an ISO 639-1 code; Fish would reject it, so it is omitted.
    expect(form.get("language")).toBeNull();
  });

  it("keeps speaker markers when the recording has several speakers", async () => {
    const text = "<|speaker:0|> Hoi. <|speaker:1|> Hallo.";
    const { fetchFn } = createRequestCaptureJsonFetch({ text });

    const result = await provider.transcribeAudio({
      buffer: Buffer.from("audio"),
      fileName: "meeting.ogg",
      apiKey: "fish-key",
      timeoutMs: 1000,
      fetchFn,
    });

    expect(result.text).toBe(text);
  });

  it("rejects a response without transcript text", async () => {
    const { fetchFn } = createRequestCaptureJsonFetch({ duration: 1 });

    await expect(
      provider.transcribeAudio({
        buffer: Buffer.from("audio"),
        fileName: "voice.ogg",
        apiKey: "fish-key",
        timeoutMs: 1000,
        fetchFn,
      }),
    ).rejects.toThrow("Fish Audio transcription response missing text");
  });

  it("reuses the Fish Audio speech key when no provider auth is configured", () => {
    expect(
      provider.resolveAuth?.({
        provider: "fish-audio",
        config: { tts: { providers: { "fish-audio": { apiKey: " tts-key " } } } },
      }),
    ).toEqual({ kind: "api-key", apiKey: "tts-key", source: "tts.providers.fish-audio.apiKey" });
    expect(provider.resolveAuth?.({ provider: "fish-audio", config: {} })).toBeNull();
  });

  it("is never auto-selected for audio", () => {
    expect(provider.autoPriority).toBeUndefined();
  });
});
