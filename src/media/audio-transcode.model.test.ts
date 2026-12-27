import { expect, it, vi } from "vitest";
import { transcodeAudioBufferForModel } from "./audio-transcode.js";

const ffmpeg = vi.hoisted(() => vi.fn());
vi.mock("./ffmpeg-exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ffmpeg-exec.js")>()),
  runFfmpeg: ffmpeg,
}));

it("refuses content that is not a known audio container without starting the converter", async () => {
  const playlist = Buffer.from("#EXTM3U\n#EXTINF:1,\nfile:///etc/hostname\n");
  await expect(
    transcodeAudioBufferForModel({ audioBuffer: playlist, maxBytes: 1024 }),
  ).rejects.toThrow("unsupported audio container");
  expect(ffmpeg).not.toHaveBeenCalled();
});

it("pins the container and file protocol and does not retry a cancelled conversion", async () => {
  const controller = new AbortController();
  ffmpeg.mockImplementation(async () => {
    controller.abort(new Error("stopped"));
    throw new Error("killed");
  });
  const audioBuffer = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(64)]);
  await expect(
    transcodeAudioBufferForModel({ audioBuffer, maxBytes: 1024, signal: controller.signal }),
  ).rejects.toThrow("stopped");
  expect(ffmpeg).toHaveBeenCalledOnce();
  const [args, options] = ffmpeg.mock.calls[0] ?? [];
  expect(args.slice(args.indexOf("-protocol_whitelist"), args.indexOf("-i"))).toEqual([
    "-protocol_whitelist",
    "file",
    "-f",
    "ogg",
  ]);
  expect(options).toMatchObject({ signal: controller.signal });
});
