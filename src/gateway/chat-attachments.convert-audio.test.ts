import { beforeEach, describe, expect, it, vi } from "vitest";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { parseMessageWithAttachments } from "./chat-attachments.js";

const transcode = vi.hoisted(() => vi.fn());
vi.mock("../media/audio-transcode.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../media/audio-transcode.js")>()),
  transcodeAudioBufferForModel: transcode,
}));

const ogg = Buffer.concat([
  Buffer.from("OggS"),
  Buffer.alloc(24),
  Buffer.from("OpusHead"),
  Buffer.alloc(2048),
]);
const mp3 = Buffer.concat([Buffer.from("ID3\u0004\0\0\0\0\0\0", "latin1"), Buffer.alloc(1024)]);

async function send(options: {
  convertAudio?: boolean;
  supported?: boolean;
  maxBytes?: number;
  clips?: number;
}) {
  return await withOpenClawTestState({ label: "convert-audio" }, async () => {
    const supportsAudio = vi.fn(async () => options.supported ?? true);
    const { offloadedRefs } = await parseMessageWithAttachments(
      "listen",
      Array.from({ length: options.clips ?? 1 }, () => ({
        type: "file",
        mimeType: "audio/ogg",
        fileName: "voice.ogg",
        content: ogg.toString("base64"),
      })),
      {
        convertAudio: options.convertAudio,
        supportsAudio,
        acceptNonImage: true,
        ...(options.maxBytes ? { maxBytes: options.maxBytes } : {}),
      },
    );
    return offloadedRefs;
  });
}

describe("app voice notes for audio-capable models", () => {
  beforeEach(() => {
    transcode.mockReset().mockResolvedValue({ buffer: mp3, contentType: "audio/mpeg" });
  });

  it("stores the converted recording with the message", async () => {
    expect((await send({ convertAudio: true }))[0]).toMatchObject({
      nativeAudio: true,
      audioUpload: true,
      mimeType: "audio/mpeg",
      label: "voice.mp3",
      sizeBytes: mp3.length,
    });
  });

  it.each([
    { name: "the option is off", convertAudio: false },
    { name: "the model has no audio input", convertAudio: true, supported: false },
  ])("keeps the original file when $name", async (options) => {
    const [ref] = await send(options);
    expect(ref).toMatchObject({ mimeType: "audio/ogg", label: "voice.ogg" });
    expect(ref?.nativeAudio).toBeUndefined();
    expect(transcode).not.toHaveBeenCalled();
  });

  it("converts within the configured upload limit", async () => {
    await send({ convertAudio: true, maxBytes: 4096 });
    expect(transcode).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ maxBytes: 4096 }));
  });

  it("keeps the original file when conversion fails", async () => {
    transcode.mockRejectedValue(new Error("ffmpeg unavailable"));
    const [ref] = await send({ convertAudio: true });
    expect(ref).toMatchObject({ mimeType: "audio/ogg", label: "voice.ogg" });
    expect(ref?.nativeAudio).toBeUndefined();
  });

  it("keeps every original when the converted message exceeds the audio limit", async () => {
    const large = Buffer.concat([mp3, Buffer.alloc(7 * 1024 * 1024)]);
    transcode.mockResolvedValue({ buffer: large, contentType: "audio/mpeg" });
    const refs = await send({ convertAudio: true, clips: 2 });
    expect(refs.map((ref) => [ref.mimeType, ref.nativeAudio])).toEqual([
      ["audio/ogg", undefined],
      ["audio/ogg", undefined],
    ]);
  });
});
