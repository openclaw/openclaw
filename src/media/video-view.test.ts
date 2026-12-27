import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { resolveSystemBin } from "../infra/resolve-system-bin.js";
import { readVideoPage } from "./video-view.js";

const ffmpeg = resolveSystemBin("ffmpeg", { trust: "standard" });
const ffprobe = resolveSystemBin("ffprobe", { trust: "standard" });
const source_ref = "clip";
const signal = new AbortController().signal;

it("rejects invalid ranges and unsupported sound before invoking a decoder", async () => {
  await expect(
    readVideoPage(Buffer.alloc(0), { source_ref, start: 3, end: 2 }, true, signal),
  ).rejects.toThrow("Invalid video time range");
  await expect(
    readVideoPage(Buffer.alloc(0), { source_ref, modalities: ["audio"] }, false, signal),
  ).rejects.toThrow("does not accept audio");
});

it.skipIf(!ffmpeg || !ffprobe)(
  "reads metadata, pages frames and extracts sound independently",
  async () => {
    const { stdout } = await promisify(execFile)(
      ffmpeg!,
      [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=red:s=96x64:d=5",
        "-f",
        "lavfi",
        "-i",
        "anullsrc=r=16000:cl=mono:d=3",
        "-c:v",
        "mpeg4",
        "-c:a",
        "aac",
        "-movflags",
        "frag_keyframe+empty_moov",
        "-f",
        "mp4",
        "pipe:1",
      ],
      { encoding: "buffer", timeout: 10000 },
    );
    const read = (args: Record<string, unknown>) =>
      readVideoPage(stdout, { source_ref, ...args }, true, signal);
    const info = await read({ modalities: [] });
    expect(info.metadata).toMatchObject({ width: 96, height: 64, hasAudio: true });
    expect(info.frames).toEqual([]);
    expect(info.audio).toBeUndefined();
    const first = await read({ fps: 4, resolution: 128, modalities: ["frames"] });
    expect(first.frames).toHaveLength(8);
    expect(first.metadata).toMatchObject({ cursor: 2 });
    expect(first.audio).toBeUndefined();
    const next = await read({ cursor: 2, end: 3 });
    expect(next.frames.map((frame) => frame.time)).toEqual([2]);
    expect(next.audio?.toString("ascii", 0, 4)).toBe("RIFF");
    const tail = await read({ start: 4, end: 5 });
    expect(tail.frames).toHaveLength(1);
    expect(tail.audio).toBeUndefined();
    expect(tail.metadata).toMatchObject({ hasAudio: true, intervalHasAudioSamples: false });
  },
  20000,
);
