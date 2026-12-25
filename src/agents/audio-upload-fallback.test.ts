import { describe, expect, it, vi } from "vitest";
import type { MediaFact } from "../media/media-facts.js";
import { withAudioUploadPrompt } from "./audio-upload-fallback.js";

const understand = vi.hoisted(() => vi.fn());
vi.mock("../auto-reply/reply/get-reply-preprocessing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auto-reply/reply/get-reply-preprocessing.js")>()),
  applyMediaUnderstandingIfNeeded: understand,
}));

describe("withAudioUploadPrompt", () => {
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
