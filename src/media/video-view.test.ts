import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { resolveSystemBin } from "../infra/resolve-system-bin.js";
import { readVideoPart } from "./video-view.js";

const ffmpeg = resolveSystemBin("ffmpeg", { trust: "standard" });
const ffprobe = resolveSystemBin("ffprobe", { trust: "standard" });
const signal = new AbortController().signal;

it.skipIf(!ffmpeg || !ffprobe)("reads frames and sound in parts", async () => {
  const args =
    "-v error -f lavfi -i color=red:s=96x64:d=12:r=4 -f lavfi -i sine=d=12 " +
    "-c:v ffv1 -c:a pcm_s16le -f matroska pipe:1";
  const { stdout: video } = await promisify(execFile)(ffmpeg!, args.split(" "), {
    encoding: "buffer",
    maxBuffer: 16 * 1024 * 1024,
  });
  const first = await readVideoPart(video, { show: "frames", start: 0, fps: 1 }, signal);
  expect(first.frames.map((frame) => frame.time)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  expect(first.summary).toContain("with sound");
  expect(first.summary).toContain("start=8");
  const last = await readVideoPart(video, { show: "frames", start: 8, fps: 1 }, signal);
  expect(last.frames).toHaveLength(4);
  expect(last.summary).not.toContain("call again");
  const sound = await readVideoPart(video, { show: "sound", start: 2, end: 4, fps: 1 }, signal);
  expect(sound.sound?.toString("ascii", 0, 4)).toBe("RIFF");
  expect(sound.sound!.length).toBeGreaterThan(60_000);
  const short = { start: 0.05, end: 0.5, fps: 1 };
  const [frame, ...others] = (await readVideoPart(video, { show: "frames", ...short }, signal))
    .frames;
  expect(frame?.time).toBeCloseTo(0.25, 1);
  expect(others).toEqual([]);
  const blip = await readVideoPart(video, { show: "sound", start: 1, end: 1.02, fps: 1 }, signal);
  expect(blip.sound!.length).toBeGreaterThan(44);
  await expect(readVideoPart(video, { show: "frames", start: 60, fps: 1 }, signal)).rejects.toThrow(
    "Nothing to show at 60s",
  );
});

it.skipIf(!ffmpeg || !ffprobe)("reports when the picture really starts", async () => {
  const args =
    "-v error -f lavfi -i sine=d=6 -itsoffset 3 -f lavfi -i color=red:s=96x64:d=3:r=4 " +
    "-c:v ffv1 -c:a pcm_s16le -f matroska pipe:1";
  const { stdout: video } = await promisify(execFile)(ffmpeg!, args.split(" "), {
    encoding: "buffer",
    maxBuffer: 16 * 1024 * 1024,
  });
  const { frames } = await readVideoPart(video, { show: "frames", start: 0, fps: 1 }, signal);
  expect(frames.map((frame) => frame.time)).toEqual([3, 4, 5]);
  const early = { show: "frames" as const, start: 0, end: 2, fps: 1 };
  await expect(readVideoPart(video, early, signal)).rejects.toThrow("different or longer range");
});

it("rejects an empty range before decoding", async () => {
  await expect(
    readVideoPart(Buffer.alloc(0), { show: "frames", start: 3, end: 2, fps: 1 }, signal),
  ).rejects.toThrow("end must be later");
});

it.skipIf(!ffprobe)("does not follow a playlist to another local file", async () => {
  const playlist = Buffer.from("#EXTM3U\n#EXTINF:1,\n/etc/hostname\n#EXT-X-ENDLIST\n");
  await expect(
    readVideoPart(playlist, { show: "frames", start: 0, fps: 1 }, signal),
  ).rejects.toThrow("Ask for an MP4 copy");
});

it.skipIf(!ffmpeg || !ffprobe)(
  "does not report local paths when the Gateway disk is full",
  async () => {
    const full = Object.assign(new Error("ENOSPC: no space left, write '/private/tmp/input'"), {
      code: "ENOSPC",
    });
    const write = vi.spyOn(fs, "writeFile").mockRejectedValueOnce(full);
    try {
      const failure = readVideoPart(Buffer.alloc(8), { show: "frames", start: 0, fps: 1 }, signal);
      await expect(failure).rejects.toThrow("free disk space");
      await expect(failure).rejects.not.toThrow("/private");
    } finally {
      write.mockRestore();
    }
  },
);
it.skipIf(!ffmpeg || !ffprobe)("allows sound but not frames above the pixel limit", async () => {
  const args =
    "-v error -f lavfi -i color=black:s=7680x4320:d=1:r=1 -f lavfi -i sine=d=1 -threads 1 -c:v ffv1 -c:a pcm_s16le -f matroska pipe:1";
  const { stdout: video } = await promisify(execFile)(ffmpeg!, args.split(" "), {
    encoding: "buffer",
    maxBuffer: 16 * 1024 * 1024,
  });
  await expect(readVideoPart(video, { show: "frames", start: 0, fps: 1 }, signal)).rejects.toThrow(
    "up to 4K",
  );
  const audio = await readVideoPart(video, { show: "sound", start: 0, fps: 1 }, signal);
  expect(audio.sound?.toString("ascii", 0, 4)).toBe("RIFF");
  expect(audio.sound!.length).toBeGreaterThan(30000);
});
