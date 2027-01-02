import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  ORIGINAL_AUDIO_FACT,
  readRuntimePromptMediaFacts,
  type MediaFact,
} from "../media/media-facts.js";
import { getMediaDir } from "../media/store.js";
import { overlayTurnRecordings, withAudioUploadPrompt } from "./audio-upload-fallback.js";

const understand = vi.hoisted(() => vi.fn());
vi.mock("../auto-reply/reply/get-reply-preprocessing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auto-reply/reply/get-reply-preprocessing.js")>()),
  applyMediaUnderstandingIfNeeded: understand,
}));

describe("withAudioUploadPrompt", () => {
  it.each([
    { name: "remote", ref: { url: "https://files.example.test/voice.ogg" } },
    { name: "unmanaged local", ref: { path: "/srv/allowed/voice.ogg" } },
  ])("keeps the note of a $name attachment on text fallback", async ({ ref }) => {
    const original: MediaFact = { ...ref, contentType: "audio/ogg", kind: "audio" };
    const clip: MediaFact = {
      url: "media://inbound/converted.mp3",
      contentType: "audio/mpeg",
      kind: "audio",
      nativeAudio: true,
      audioUpload: true,
      audioTurnOnly: true,
      [ORIGINAL_AUDIO_FACT]: original,
    };
    const result = await withAudioUploadPrompt({ prompt: "typed", media: [clip] }, [clip], {
      config: {},
      provider: "anthropic",
      modelId: "text-only",
      assertCurrent: () => {},
    });
    expect(result.prompt).toContain(ref.url ?? ref.path);
    expect(result.prompt).not.toContain("converted.mp3");
  });

  it("does not reselect a skipped or failed upload on text fallback", async () => {
    const file: MediaFact = {
      url: "media://inbound/second.mp3",
      kind: "audio",
      nativeAudio: true,
      audioUpload: true,
      audioSelectionComplete: true,
    };
    await withAudioUploadPrompt({ prompt: "typed", media: [file] }, [file], {
      config: {},
      provider: "anthropic",
      modelId: "text-only",
      assertCurrent: () => {},
    });
    expect(understand).not.toHaveBeenCalled();
  });

  it("does not transcribe or describe a voice note whose transcript is already in the prompt", async () => {
    const voice: MediaFact = {
      path: "/state/media/inbound/voice.mp3",
      url: "media://inbound/voice.mp3",
      contentType: "audio/mpeg",
      kind: "audio",
      nativeAudio: true,
      audioUpload: true,
      transcribed: true,
    };
    const result = await withAudioUploadPrompt(
      { prompt: "[Audio]\nTranscript:\nhello", media: [voice] },
      [voice],
      { config: {}, provider: "anthropic", modelId: "text-only", assertCurrent: () => {} },
    );
    expect(result.prompt).toBe("[Audio]\nTranscript:\nhello");
    expect(result.media?.[0]?.nativeAudio).toBeUndefined();
    expect(understand).not.toHaveBeenCalled();
  });
});

describe("overlayTurnRecordings", () => {
  const upload = { url: "media://inbound/voice.ogg", contentType: "audio/ogg", kind: "audio" };
  const wav = {
    url: "media://inbound/tone.wav",
    contentType: "audio/wav",
    kind: "audio",
    nativeAudio: true,
    audioUpload: true,
  };
  const converted: MediaFact = {
    url: "media://inbound/voice.mp3",
    contentType: "audio/mpeg",
    kind: "audio",
    nativeAudio: true,
    audioUpload: true,
    audioTurnOnly: true,
  };
  const user = (idempotencyKey: string, media: object[]) =>
    ({
      role: "user",
      content: "listen",
      timestamp: 1,
      idempotencyKey,
      __openclaw: { media },
    }) as never;

  it("matches reordered recordings to their sources and excludes unrelated files", () => {
    const first = { ...upload, kind: "audio" as const };
    const second = { ...first, url: "media://inbound/second.ogg" };
    const third = { ...first, url: "media://inbound/third.ogg" };
    const one = { ...converted, [ORIGINAL_AUDIO_FACT]: first };
    const two = { ...converted, url: "media://inbound/second.mp3", [ORIGINAL_AUDIO_FACT]: second };
    const [active] = overlayTurnRecordings([user("now", [first, third, second])], {
      idempotencyKey: "now",
      media: [two, one],
    });
    const files = readRuntimePromptMediaFacts(active ?? {});
    expect(files?.map((file) => file.url)).toEqual([one.url, third.url, two.url]);
    expect(files?.[1]?.nativeAudio).toBeUndefined();
  });

  it("does not substitute a different recording even when counts match", () => {
    const other = { ...upload, url: "media://inbound/other.ogg", kind: "audio" as const };
    const messages = [user("now", [upload])];
    const result = overlayTurnRecordings(messages, {
      idempotencyKey: "now",
      media: [{ ...converted, [ORIGINAL_AUDIO_FACT]: other }],
    });
    expect(result).toBe(messages);
  });

  it("projects a managed path-only original without exposing local paths", async () => {
    const original = {
      path: path.join(getMediaDir(), "inbound", "source.ogg"),
      contentType: "audio/ogg",
      kind: "audio" as const,
    };
    const voice = { ...converted, [ORIGINAL_AUDIO_FACT]: original };
    const result = await withAudioUploadPrompt({ prompt: "listen", media: [voice] }, [voice], {
      config: { tools: { media: { audio: { enabled: false } } } },
      provider: "anthropic",
      modelId: "text-only",
      assertCurrent: () => {},
    });
    expect(result.prompt).toContain("media://inbound/source.ogg");
    expect(result.prompt).not.toContain(original.path);
    expect(result.prompt).not.toContain(converted.url);
  });

  it("names the original Ogg on text fallback without transcription", async () => {
    const voice = { ...converted, [ORIGINAL_AUDIO_FACT]: { ...upload, kind: "audio" as const } };
    const result = await withAudioUploadPrompt({ prompt: "listen", media: [voice] }, [voice], {
      config: { tools: { media: { audio: { enabled: false } } } },
      provider: "anthropic",
      modelId: "text-only",
      assertCurrent: () => {},
    });
    expect(result.prompt).toContain(upload.url);
    expect(result.prompt).not.toContain(converted.url);
    expect(result.media?.[0]?.url).toBe(upload.url);
  });

  it("does not restore a saved channel recording after queued opt-out", () => {
    for (const media of [[upload as MediaFact], []]) {
      const messages = [user("now", [converted])];
      const result = overlayTurnRecordings(messages, { idempotencyKey: "now", media });
      const facts = readRuntimePromptMediaFacts(result[0] ?? {});
      expect(facts).toHaveLength(1);
      expect(facts?.[0]?.nativeAudio).toBeUndefined();
      expect(facts?.[0]?.audioTurnOnly).toBeUndefined();
      expect(messages[0]).toHaveProperty("__openclaw.media.0.nativeAudio", true);
    }
  });

  it("adds converted recordings to the current message only", () => {
    const messages = [user("old", [upload]), user("now", [wav, upload]), user("later", [upload])];
    const result = overlayTurnRecordings(messages, {
      idempotencyKey: "now",
      media: [wav as MediaFact, converted],
    });
    expect(result[0]).toBe(messages[0]);
    expect(result[2]).toBe(messages[2]);
    expect(readRuntimePromptMediaFacts(result[1] ?? {})).toMatchObject([
      { url: wav.url },
      { url: converted.url, audioTurnOnly: true },
    ]);
    expect(messages[1]).toHaveProperty("__openclaw.media.1.url", upload.url);
    expect(readRuntimePromptMediaFacts(messages[1] ?? {})).toBeUndefined();
  });

  it("leaves messages alone when the recordings do not match", () => {
    const messages = [user("now", [upload])];
    expect(overlayTurnRecordings(messages, { idempotencyKey: "other", media: [converted] })).toBe(
      messages,
    );
    expect(
      overlayTurnRecordings(messages, { idempotencyKey: "now", media: [converted, converted] }),
    ).toBe(messages);
  });
});
