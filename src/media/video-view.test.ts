import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished, vi } from "vitest";
import { resolveSystemBin } from "../infra/resolve-system-bin.js";
import { runCommandBuffered } from "../process/exec.js";
import { runFfprobe } from "./ffmpeg-exec.js";
import { readVideoPage } from "./video-view.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    mkdtemp: vi.fn(actual.mkdtemp),
    writeFile: vi.fn(actual.writeFile),
    rm: vi.fn(actual.rm),
  };
});
vi.mock("./ffmpeg-exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ffmpeg-exec.js")>();
  return { ...actual, runFfprobe: vi.fn(actual.runFfprobe) };
});

vi.mock("../process/exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../process/exec.js")>();
  return { ...actual, runCommandBuffered: vi.fn(actual.runCommandBuffered) };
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
async function encode(args: string[], name: string) {
  const dir = await mkdtemp(path.join(tmpdir(), "video-view-test-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, name);
  await promisify(execFile)(ffmpeg!, ["-v", "error", ...args, file], { timeout: 10000 });
  return await readFile(file);
}
const render = (args: string[]) => encode([...args, "-c:v", "mpeg4", "-c:a", "aac"], "clip.mkv");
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
    // Bounds finer than a microsecond keep the same half-open comparison.
    expect(await times(whole, { end: 1.0000004 })).toEqual([0, 1]);
    expect(await times(whole, { start: 1.0000004, end: 1.5, fps: 4 })).toEqual([1.025, 1.25]);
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

// One-sample audio packets make a full packet listing larger than the probe buffer.
it.skipIf(!ffmpeg || !ffprobe)(
  "reads a short interval of a packet-dense Matroska that starts late",
  async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "video-dense-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, "dense.mkv");
    const args = [
      "-f lavfi -i color=c=red:s=64x64:r=10:d=40",
      "-f lavfi -i sine=frequency=440:sample_rate=8000:duration=40",
      "-af asetnsamples=n=1 -c:v libx264 -g 10 -c:a pcm_u8 -output_ts_offset 10",
    ].flatMap((part) => part.split(" "));
    await promisify(execFile)(ffmpeg!, ["-v", "error", ...args, file], { timeout: 20000 });
    const page = await readVideoPage(
      await readFile(file),
      { source_ref, start: 38, modalities: ["frames"] },
      false,
      signal,
    );
    expect(page.metadata).toMatchObject({ duration: 40, end: 40, cursor: undefined });
    expect(page.frames.map((frame) => frame.time)).toEqual([38, 39]);
  },
  30000,
);

it("reports a temporary file failure without host paths", async () => {
  vi.mocked(writeFile).mockRejectedValueOnce(hostFailure());
  await expect(readVideoPage(Buffer.from("x"), { source_ref }, true, signal)).rejects.toThrow(
    /^Could not prepare this video/,
  );
  const missing = () =>
    Object.assign(new Error(`ENOENT: no such file or directory, mkdtemp '${tmpdir()}/x'`), {
      code: "ENOENT",
    });
  vi.mocked(mkdtemp).mockRejectedValueOnce(missing()).mockRejectedValueOnce(missing());
  await expect(readVideoPage(Buffer.from("x"), { source_ref }, true, signal)).rejects.toThrow(
    /^Could not prepare this video/,
  );
  await expect(readVideoPage(Buffer.from("x"), { source_ref }, true, signal)).rejects.toThrow(
    /temporary directory is missing or not writable/,
  );
  vi.mocked(mkdtemp).mockRejectedValueOnce(missing());
  // Windows reads TEMP or TMP, so naming only TMPDIR would not repair the fault there.
  await expect(readVideoPage(Buffer.from("x"), { source_ref }, true, signal)).rejects.toThrow(
    /TEMP or TMP on Windows/,
  );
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
    const read = (args: Record<string, unknown>) =>
      readVideoPage(clip, { source_ref, modalities: ["frames"], ...args }, true, signal);
    expect((await read({ modalities: [] })).metadata.duration).toBe(5);
    const last = await read({ start: 4 });
    expect(last.frames.map((frame) => frame.time)).toEqual([4]);
    expect(last.metadata).toMatchObject({ end: 5, cursor: undefined });
    await expect(read({ start: 5 })).rejects.toThrow("outside the video");
  },
  30000,
);

// Picture from the start, sound two seconds later, the whole container starting at 10.
const lateStart = [
  "-f",
  "lavfi",
  "-i",
  "color=red:s=96x64:r=10:d=5",
  "-itsoffset",
  "2",
  ...source(tone, 3),
  "-output_ts_offset",
  "10",
];

it.skipIf(!ffmpeg || !ffprobe).each(["clip.mkv", "clip.webm", "clip.mp4", "clip.mov"])(
  "keeps duration, pictures and sound on one timeline for a late-starting %s",
  async (name) => {
    const codecs = name.endsWith("webm") ? ["libvpx", "libopus"] : ["mpeg4", "aac"];
    const clip = await encode([...lateStart, "-c:v", codecs[0]!, "-c:a", codecs[1]!], name);
    const page = await readVideoPage(clip, { source_ref, start: 1 }, true, signal);
    expect(page.metadata).toMatchObject({ start: 1, cursor: undefined });
    expect(page.metadata.duration).toBeCloseTo(5, 1);
    expect(page.frames.map((frame) => frame.time)).toEqual([1, 2, 3, 4]);
    expect(loudness(page.audio!).slice(0, 4)).toEqual([false, true, true, true]);
  },
  30000,
);

it.skipIf(!ffmpeg || !ffprobe).each([10, 1])(
  "does not shorten a late Matroska clip whose duration is already a length (%i fps)",
  async (fps) => {
    const clip = await render([
      "-f",
      "lavfi",
      "-i",
      `color=red:s=96x64:r=${fps}:d=5`,
      "-output_ts_offset",
      String(fps),
    ]);
    // FFmpeg stores the end timestamp; rewrite the 8-byte Duration element to a length.
    const at = clip.indexOf(Buffer.from([0x44, 0x89, 0x88]));
    expect(clip.readDoubleBE(at + 3)).toBe((fps + 5) * 1000);
    clip.writeDoubleBE(5000, at + 3);
    const page = await readVideoPage(clip, { source_ref, start: 4 }, true, signal);
    expect(page.metadata.duration).toBe(5);
    expect(page.frames.map((frame) => frame.time)).toEqual([4]);
  },
  30000,
);

// Cover art listed ahead of the moving track: move the MP4 `udta` box before `trak`.
function coverFirst(mp4: Buffer) {
  const boxes = (data: Buffer) => {
    const found: Buffer[] = [];
    for (let at = 0; at < data.length; at += data.readUInt32BE(at)) {
      found.push(data.subarray(at, at + data.readUInt32BE(at)));
    }
    return found;
  };
  const kind = (box: Buffer) => box.toString("ascii", 4, 8);
  const rank = (box: Buffer) => ["mvhd", "udta"].indexOf(kind(box)) >>> 0;
  return Buffer.concat(
    boxes(mp4).map((box) =>
      kind(box) === "moov"
        ? Buffer.concat([
            box.subarray(0, 8),
            ...boxes(box.subarray(8)).toSorted((a, b) => rank(a) - rank(b)),
          ])
        : box,
    ),
  );
}

it.skipIf(!ffmpeg || !ffprobe)(
  "reads size and pictures from the moving track when cover art is listed first",
  async () => {
    const clip = coverFirst(
      await encode(
        [
          "-f",
          "lavfi",
          "-i",
          "color=red:s=96x64:r=10:d=2",
          "-f",
          "lavfi",
          "-i",
          "color=blue:s=320x240:r=1:d=1",
          "-map",
          "0",
          "-map",
          "1",
          "-c:v:0",
          "mpeg4",
          "-c:v:1",
          "png",
          "-disposition:v:1",
          "attached_pic",
        ],
        "clip.mp4",
      ),
    );
    const page = await readVideoPage(clip, { source_ref, modalities: ["frames"] }, true, signal);
    expect(page.metadata).toMatchObject({ width: 96, height: 64 });
    expect(page.frames.map((frame) => frame.time)).toEqual([0, 1]);
    // PNG IHDR width and height: 96x64 scaled to the 360 short side.
    const png = Buffer.from(page.frames[0]!.data, "base64");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([540, 360]);
  },
  30000,
);

it.skipIf(!ffmpeg || !ffprobe)(
  "pages sound alone by its own limit, not by the picture budget",
  async () => {
    const clip = await render([
      "-f",
      "lavfi",
      "-i",
      "color=red:s=128x72:r=10:d=12",
      ...source(tone, 12),
    ]);
    const read = (args: Record<string, unknown>) =>
      readVideoPage(clip, { source_ref, fps: 4, resolution: 720, ...args }, true, signal);
    const sound = await read({ modalities: ["audio"], end: 10 });
    expect(sound.metadata).toMatchObject({ end: 10, cursor: undefined });
    expect(loudness(sound.audio!)).toEqual(Array.from({ length: 10 }, () => true));
    expect((await read({ modalities: ["audio"] })).metadata).toMatchObject({ cursor: 10 });
    // Pictures in the same request keep the bounded page.
    const both = await read({ modalities: ["frames", "audio"], end: 10 });
    expect(both.metadata).toMatchObject({ cursor: 0.5 });
  },
  30000,
);

it.skipIf(!ffmpeg || !ffprobe)(
  "reads a short interval when a long keyframe gap defeats exact duration recovery",
  async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "video-long-gop-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, "long-gop.mkv");
    const args = [
      "-f lavfi -i color=c=red:s=64x64:r=10:d=40",
      "-f lavfi -i sine=frequency=440:sample_rate=8000:duration=40",
      "-af asetnsamples=n=1 -c:v libx264 -g 100000 -sc_threshold 0 -c:a pcm_u8",
      "-output_ts_offset 10",
    ].flatMap((part) => part.split(" "));
    await promisify(execFile)(ffmpeg!, ["-v", "error", ...args, file], { timeout: 20000 });
    const page = await readVideoPage(
      await readFile(file),
      { source_ref, start: 1, end: 3, modalities: ["frames"] },
      false,
      signal,
    );
    expect(page.frames.map((frame) => frame.time)).toEqual([1, 2]);
    // The container stores the end timestamp here; unrecovered, it only bounds the length.
    expect(page.metadata).toMatchObject({ duration: 50, durationIsUpperBound: true, end: 3 });
  },
  30000,
);

it.skipIf(!ffmpeg || !ffprobe).each(["clip.mkv", "clip.webm", "clip.mp4", "clip.mov"])(
  "does not report padding before a late soundtrack as sound in %s",
  async (name) => {
    const codecs = name.endsWith("webm") ? ["libvpx", "libopus"] : ["mpeg4", "aac"];
    for (const offset of ["0", "10"]) {
      const clip = await encode(
        [...lateStart.slice(0, -1), offset, "-c:v", codecs[0]!, "-c:a", codecs[1]!],
        name,
      );
      const read = (start: number, end: number) =>
        readVideoPage(clip, { source_ref, start, end }, true, signal);
      const before = await read(0, 1);
      expect(before.audio).toBeUndefined();
      expect(before.metadata).toMatchObject({ intervalHasAudioSamples: false });
      expect(before.frames).toHaveLength(1);
      const across = await read(1, 3);
      expect(across.metadata).toMatchObject({ intervalHasAudioSamples: true });
      expect(loudness(across.audio!)).toEqual([false, true]);
    }
  },
  30000,
);

it.skipIf(!ffmpeg || !ffprobe)(
  "decodes through the shared bounded runner and honors cancellation",
  async () => {
    const clip = await render([...source(red, 2), ...source(tone, 2)]);
    vi.mocked(runCommandBuffered).mockClear();
    const owner = new AbortController();
    const page = await readVideoPage(clip, { source_ref }, true, owner.signal);
    expect(page.frames).toHaveLength(2);
    expect(page.audio?.toString("ascii", 0, 4)).toBe("RIFF");
    const calls = vi.mocked(runCommandBuffered).mock.calls;
    expect(calls).toHaveLength(2);
    for (const [argv, options] of calls) {
      expect(argv[0]).toBe(ffmpeg);
      expect(options).toEqual({
        signal: owner.signal,
        timeoutMs: 10000,
        maxOutputBytes: 4 * 1024 * 1024,
      });
    }
    const reason = new Error("tool cancelled");
    const actual = await vi.importActual<typeof import("../process/exec.js")>("../process/exec.js");
    vi.mocked(runCommandBuffered).mockImplementationOnce((argv, options) => {
      const running = actual.runCommandBuffered(argv, options);
      owner.abort(reason);
      return running;
    });
    await expect(readVideoPage(clip, { source_ref }, true, owner.signal)).rejects.toBe(reason);
  },
  30000,
);

// A WebM written to a pipe cannot be rewound to record its duration, like many live recordings.
it.skipIf(!ffmpeg || !ffprobe)(
  "explains how to re-export a WebM that records no duration",
  async () => {
    const { stdout: live } = await promisify(execFile)(
      ffmpeg!,
      ["-v", "error", ...source(red, 3), "-c:v", "libvpx", "-f", "webm", "pipe:1"],
      { encoding: "buffer", timeout: 10000 },
    );
    const read = (bytes: Buffer) =>
      readVideoPage(bytes, { source_ref, start: 0, end: 2 }, false, signal);
    await expect(read(live)).rejects.toThrow(
      /does not record its duration.*ffmpeg -i input\.webm -c copy output\.webm.*attach/,
    );
    const dir = await mkdtemp(path.join(tmpdir(), "video-view-test-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const input = path.join(dir, "input.webm");
    await writeFile(input, live);
    const fixed = await encode(["-i", input, "-c", "copy"], "output.webm");
    expect((await read(fixed)).frames).toHaveLength(2);
  },
  30000,
);

const picture = (size: string) => [
  "-f",
  "lavfi",
  "-i",
  `color=red:s=${size}:r=1:d=1`,
  "-c:v",
  "png",
];

it.skipIf(!ffmpeg || !ffprobe)(
  "keeps decoded frames when the soundtrack cannot be decoded",
  async () => {
    const clip = await encode(
      [...source(red, 3), ...source(tone, 3), "-c:v", "mpeg4", "-c:a", "aac"],
      "clip.mkv",
    );
    const codec = clip.indexOf("A_AAC");
    expect(codec).toBeGreaterThan(0);
    clip.write("A_ZZZ", codec);
    const page = await readVideoPage(clip, { source_ref }, true, signal);
    expect(page.frames.map((frame) => frame.time)).toEqual([0, 1, 2]);
    expect(page.audio).toBeUndefined();
    expect(page.metadata).toMatchObject({
      hasAudio: true,
      audioUnavailable: expect.stringMatching(/frames only.*re-exported.*AAC or Opus/),
    });
    expect(page.metadata).not.toHaveProperty("intervalHasAudioSamples");
    await expect(
      readVideoPage(clip, { source_ref, modalities: ["audio"] }, true, signal),
    ).rejects.toThrow(/Could not decode this interval/);
    const stop = new AbortController();
    const probeFile = vi.mocked(runFfprobe).getMockImplementation()!;
    vi.mocked(runFfprobe)
      .mockImplementationOnce(probeFile)
      .mockImplementationOnce(async () => {
        stop.abort(new Error("Stopped by user"));
        throw new Error("killed");
      });
    await expect(readVideoPage(clip, { source_ref }, true, stop.signal)).rejects.toThrow(
      "Stopped by user",
    );
  },
  30000,
);

it.skipIf(!ffmpeg || !ffprobe)(
  "says how to export a video with unsupported dimensions",
  async () => {
    await expect(
      readVideoPage(await encode(picture("4200x4096"), "clip.mkv"), { source_ref }, false, signal),
    ).rejects.toThrow(
      /^Unsupported video dimensions.*16,777,216 pixels.*1920x1080.*attach the new file/,
    );
    await expect(
      readVideoPage(await encode(picture("2000x2"), "clip.mkv"), { source_ref }, false, signal),
    ).rejects.toThrow(/^Unsupported video aspect ratio.*960 times.*16:9.*attach the new file/);
  },
  30000,
);
