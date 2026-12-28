import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished, vi } from "vitest";
import { resolveSystemBin } from "../infra/resolve-system-bin.js";
import { runFfprobe } from "./ffmpeg-exec.js";
import { readVideoPage } from "./video-view.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, writeFile: vi.fn(actual.writeFile), rm: vi.fn(actual.rm) };
});
vi.mock("./ffmpeg-exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ffmpeg-exec.js")>();
  return { ...actual, runFfprobe: vi.fn(actual.runFfprobe) };
});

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
    // AAC priming can shift the first video frame off the sampling grid.
    const probe = JSON.parse(
      execFileSync(
        ffprobe!,
        [
          "-v",
          "error",
          "-select_streams",
          "v:0",
          "-show_entries",
          "stream=time_base:frame=pts",
          "-of",
          "json",
          "pipe:0",
        ],
        { input: stdout, encoding: "utf8", timeout: 10000 },
      ),
    ) as {
      streams: { time_base: string }[];
      frames: { pts: number }[];
    };
    const [num, den] = probe.streams[0]!.time_base.split("/").map(Number);
    const firstPts = probe.frames.find(({ pts }) => pts * num! >= 2 * den!)!.pts;
    expect(firstPts * num!).toBeLessThan(3 * den!);
    expect(next.frames.map((frame) => frame.time)).toEqual([
      Math.round((firstPts * num! * 1e6) / den!) / 1e6,
    ]);
    expect(next.audio?.toString("ascii", 0, 4)).toBe("RIFF");
    const tail = await read({ start: 4, end: 5 });
    expect(tail.frames).toHaveLength(1);
    expect(tail.audio).toBeUndefined();
    expect(tail.metadata).toMatchObject({ hasAudio: true, intervalHasAudioSamples: false });
  },
  20000,
);

// A seekable output keeps the container duration that the reader requires.
async function render(args: string[]) {
  const dir = await mkdtemp(path.join(tmpdir(), "video-view-test-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "clip.mkv");
  await promisify(execFile)(
    ffmpeg!,
    ["-v", "error", ...args, "-c:v", "mpeg4", "-c:a", "aac", file],
    {
      timeout: 10000,
    },
  );
  return await readFile(file);
}
const red = ["-f", "lavfi", "-i", "color=red:s=96x64:r=10:d="];
const tone = ["-f", "lavfi", "-i", "sine=f=440:d="];
const source = (input: string[], seconds: number) => [
  ...input.slice(0, -1),
  `${input.at(-1)}${seconds}`,
];
// Mean sample magnitude of each whole second in a 16 kHz mono WAV.
function loudness(wav: Buffer) {
  const pcm = wav.subarray(wav.indexOf("data") + 8);
  return Array.from({ length: Math.round(pcm.length / 32000) }, (_, second) => {
    let sum = 0;
    for (let at = second * 32000; at + 1 < Math.min(pcm.length, (second + 1) * 32000); at += 2) {
      sum += Math.abs(pcm.readInt16LE(at));
    }
    return sum / 16000 > 500;
  });
}

it.skipIf(!ffmpeg || !ffprobe)(
  "labels late frames with decoded times and keeps sound on the clip timeline",
  async () => {
    const lateVideo = await render([
      ...source(tone, 5),
      "-itsoffset",
      "2",
      ...source(red, 3),
      "-map",
      "1:v",
      "-map",
      "0:a",
    ]);
    const first = await readVideoPage(lateVideo, { source_ref, end: 4 }, true, signal);
    expect(first.frames.map((frame) => frame.time)).toEqual([2, 3]);
    expect(loudness(first.audio!)).toEqual([true, true, true, true]);
    const later = await readVideoPage(lateVideo, { source_ref, start: 1, end: 4 }, true, signal);
    expect(later.frames.map((frame) => frame.time)).toEqual([2, 3]);
    expect(loudness(later.audio!)).toEqual([true, true, true]);
    const gap = await readVideoPage(lateVideo, { source_ref, end: 2 }, true, signal);
    expect(gap.frames).toEqual([]);
    expect(gap.metadata).toMatchObject({ intervalHasVideoFrames: false });
    const lateAudio = await render([
      ...source(red, 5),
      "-itsoffset",
      "2",
      ...source(tone, 3),
      "-map",
      "0:v",
      "-map",
      "1:a",
    ]);
    const page = await readVideoPage(lateAudio, { source_ref, end: 4 }, true, signal);
    expect(loudness(page.audio!)).toEqual([false, false, true, true]);
  },
  30000,
);

it.skipIf(!ffmpeg || !ffprobe)("passes tool cancellation to the probe", async () => {
  const owner = new AbortController().signal;
  await readVideoPage(Buffer.from("broken"), { source_ref }, true, owner).catch(() => {});
  expect(vi.mocked(runFfprobe).mock.lastCall?.[1]).toMatchObject({ signal: owner });
});

it.skipIf(!ffmpeg || !ffprobe)("explains an unreadable video without host paths", async () => {
  const error = await readVideoPage(Buffer.from("broken"), { source_ref }, true, signal).catch(
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toMatch(/Attach an MP4, MOV, MKV, or WebM/);
  expect((error as Error).message).not.toContain(tmpdir());
});

it.skipIf(!ffmpeg || !ffprobe)(
  "returns only pictures decoded inside the interval, labelled with their own time",
  async () => {
    const clip = await render([
      ...source(tone, 5),
      "-itsoffset",
      "2.05",
      "-f",
      "lavfi",
      "-i",
      "color=red:s=96x64:r=20:d=2",
      "-map",
      "1:v",
      "-map",
      "0:a",
    ]);
    const read = (end: number) =>
      readVideoPage(clip, { source_ref, end, modalities: ["frames"] }, true, signal);
    expect((await read(2.03)).frames).toEqual([]);
    expect((await read(4)).frames.map((frame) => frame.time)).toEqual([2.05, 3]);
  },
  30000,
);

// Pictures every 25 ms; times are exact millisecond ticks in the Matroska source.
const fine = (seconds: number) => `color=red:s=96x64:r=40:d=${seconds}`;

it.skipIf(!ffmpeg || !ffprobe)(
  "keeps decoded times and the requested bounds, without snapping or a shortened tail",
  async () => {
    const late = await render([
      ...source(tone, 5),
      "-itsoffset",
      "2.025",
      "-f",
      "lavfi",
      "-i",
      fine(2),
      "-map",
      "1:v",
      "-map",
      "0:a",
    ]);
    const whole = await render(["-f", "lavfi", "-i", fine(3)]);
    const times = async (clip: Buffer, args: Record<string, unknown>) =>
      (
        await readVideoPage(clip, { source_ref, modalities: ["frames"], ...args }, true, signal)
      ).frames.map((frame) => frame.time);
    expect(await times(late, { end: 4 })).toEqual([2.025, 3]);
    // A picture less than 1 ms before the end is inside; one exactly on the end is not.
    expect(await times(late, { end: 2.0254 })).toEqual([2.025]);
    expect(await times(late, { end: 2.025 })).toEqual([]);
    expect(await times(whole, { end: 1 })).toEqual([0]);
    expect(await times(whole, { end: 1.000001 })).toEqual([0, 1]);
    expect(await times(whole, { start: 0.5, end: 1.000001, fps: 2 })).toEqual([0.5, 1]);
    // A picture less than 1 ms before the start is outside.
    expect(await times(late, { start: 2.0254, end: 2.5, fps: 4 })).toEqual([2.05, 2.275]);
    // The last sample period may be shorter than the others.
    expect(await times(whole, { start: 0.025, end: 2.0254 })).toEqual([0.025, 1.025, 2.025]);
  },
  30000,
);

const hostFailure = () =>
  Object.assign(new Error(`ENOSPC: no space left on device, open '${tmpdir()}/private/input'`), {
    code: "ENOSPC",
  });

it("reports a temporary file failure without host paths", async () => {
  vi.mocked(writeFile).mockRejectedValueOnce(hostFailure());
  await expect(readVideoPage(Buffer.from("x"), { source_ref }, true, signal)).rejects.toThrow(
    /^Could not prepare this video/,
  );
  onTestFinished(() => void vi.unstubAllEnvs());
  vi.stubEnv("TMPDIR", "/nonexistent-video-view");
  await expect(readVideoPage(Buffer.from("x"), { source_ref }, true, signal)).rejects.toThrow(
    /^Could not prepare this video/,
  );
  await expect(readVideoPage(Buffer.from("x"), { source_ref }, true, signal)).rejects.toThrow(
    /temporary directory is missing or not writable/,
  );
  vi.unstubAllEnvs();
  vi.mocked(writeFile).mockRejectedValueOnce(hostFailure());
  const full = await readVideoPage(Buffer.from("x"), { source_ref }, true, signal).catch(
    (caught: unknown) => caught,
  );
  expect((full as Error).message).toMatch(/Free disk space on the Gateway host/);
  expect((full as Error).message).not.toContain(tmpdir());
  expect((full as Error).cause).toBeUndefined();
});

it.skipIf(!ffmpeg || !ffprobe)("keeps the outcome when cleanup fails", async () => {
  vi.mocked(rm).mockRejectedValueOnce(hostFailure());
  await expect(readVideoPage(Buffer.from("broken"), { source_ref }, true, signal)).rejects.toThrow(
    /Attach an MP4/,
  );
});

it.skipIf(!ffmpeg || !ffprobe)(
  "counts request times from a container that does not start at zero",
  async () => {
    const clip = await render([
      "-f",
      "lavfi",
      "-i",
      "color=red:s=96x64:r=10:d=5",
      "-output_ts_offset",
      "10",
    ]);
    const times = async (start: number, end: number) =>
      (
        await readVideoPage(clip, { source_ref, start, end, modalities: ["frames"] }, true, signal)
      ).frames.map((frame) => frame.time);
    expect(await times(0, 2)).toEqual([0, 1]);
    expect(await times(0.5, 2.5)).toEqual([0.5, 1.5]);
  },
  30000,
);
