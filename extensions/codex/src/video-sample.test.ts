import { expect, it, vi } from "vitest";
import { sampleVideo } from "./video-sample.js";

const { exec } = vi.hoisted(() => ({ exec: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => {
  const { promisify } = await import("node:util");
  return {
    ...(await importOriginal<typeof import("node:child_process")>()),
    execFile: Object.assign(vi.fn(), { [promisify.custom]: exec }),
  };
});

vi.mock("openclaw/plugin-sdk/file-access-runtime", () => ({
  readFileWithinRoot: async () => ({ buffer: Buffer.from("synthetic MP4") }),
}));

vi.mock("openclaw/plugin-sdk/media-ffmpeg", () => ({
  resolveFfmpegBin: () => "ffmpeg",
}));

function mockAudioPassError(message: string) {
  const frame = Buffer.from("synthetic JPEG");
  const error = Object.assign(new Error("FFmpeg exited with code 1"), {
    stderr: Buffer.from(message),
  });
  exec.mockReset().mockResolvedValueOnce({ stdout: frame }).mockRejectedValueOnce(error);
  return { frame, error };
}

it.each([
  "Output file #0 does not contain any stream\n",
  "[out#0/wav @ 0x1234] Output file does not contain any stream\r\n" +
    "Error opening output file pipe:1.\r\nError opening output files: Invalid argument\r\n",
])("keeps frames when FFmpeg reports no audio stream: %j", async (stderr) => {
  const { frame } = mockAudioPassError(stderr);
  await expect(sampleVideo("/workspace", "clip.mp4", 0, 1, 1)).resolves.toEqual({
    frames: [{ time: 0, data: frame }],
    audio: undefined,
    audioSeconds: 0,
  });
});

it("suggests an earlier start when seeking past the end of the clip", async () => {
  exec.mockReset().mockResolvedValueOnce({ stdout: Buffer.alloc(0) });
  await expect(sampleVideo("/workspace", "clip.mp4", 20, 1, 1)).rejects.toThrow(
    "Choose a start time inside the clip and retry.",
  );
  expect(exec).toHaveBeenCalledTimes(1);
});

it("suggests a compatible export for an unsupported soundtrack", async () => {
  exec
    .mockReset()
    .mockResolvedValueOnce({ stdout: Buffer.from("synthetic JPEG") })
    .mockResolvedValueOnce({ stdout: Buffer.alloc(64) });
  await expect(sampleVideo("/workspace", "clip.mp4", 0, 1, 1)).rejects.toThrow(
    "Export the clip as MP4 with AAC audio",
  );
});

it("preserves a genuine audio decode failure", async () => {
  const { error } = mockAudioPassError("Error while decoding stream #0:1: Invalid data found\n");
  await expect(sampleVideo("/workspace", "clip.mp4", 0, 1, 1)).rejects.toMatchObject({
    message: expect.stringContaining("Unable to decode the requested MP4 interval"),
    cause: error,
  });
});
