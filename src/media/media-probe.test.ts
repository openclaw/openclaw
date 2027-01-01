import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { readImageMetadataFromPrefix } from "./image-header-metadata.js";
import type { MediaProbeKind, MediaProbeResult } from "./media-probe.js";

const { runFfprobe } = vi.hoisted(() => ({
  runFfprobe: vi.fn<typeof import("./ffmpeg-exec.js").runFfprobe>(),
}));

vi.mock("./ffmpeg-exec.js", () => ({
  runFfprobe,
}));

const stdinFile = { fd: 17, source: { path: "/probe", dev: 1n, ino: 2n } };
let testDir = "";
let songPath = "";
let clipPath = "";
let voicePath = "";
let probeMediaFilesWithinBudget: typeof import("./media-probe.js").probeMediaFilesWithinBudget;
let probePlaybackMediaFile: typeof import("./media-probe.js").probePlaybackMediaFile;
let probeVideoDimensions: typeof import("./media-probe.js").probeVideoDimensions;

beforeAll(async () => {
  vi.resetModules();
  ({ probeMediaFilesWithinBudget, probePlaybackMediaFile, probeVideoDimensions } =
    await import("./media-probe.js"));
  testDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-media-probe-"));
  songPath = path.join(testDir, "song.mp3");
  clipPath = path.join(testDir, "clip.mp4");
  voicePath = path.join(testDir, "voice.ogg");
  await Promise.all([
    fs.writeFile(songPath, "song"),
    fs.writeFile(clipPath, "clip"),
    fs.writeFile(voicePath, "voice"),
  ]);
});

afterAll(async () => {
  try {
    await fs.rm(testDir, { recursive: true, force: true });
  } finally {
    vi.doUnmock("./ffmpeg-exec.js");
    vi.resetModules();
  }
});

beforeEach(() => {
  runFfprobe.mockReset();
});

function mockPalVideoProbe(sampleAspectRatio: string, rotation: number) {
  runFfprobe.mockResolvedValueOnce(
    JSON.stringify({
      streams: [
        {
          codec_type: "video",
          width: 720,
          height: 576,
          sample_aspect_ratio: sampleAspectRatio,
          side_data_list: [{ rotation }],
        },
      ],
    }),
  );
}

async function probeMediaFile(
  filePath: string,
  kind: MediaProbeKind | "image",
): Promise<MediaProbeResult> {
  const [result] = await probeMediaFilesWithinBudget([{ filePath, kind }], {
    budgetMs: 3000,
    concurrency: 1,
    maxProbes: 1,
  });
  return result ?? {};
}

describe("probeMediaFile", () => {
  it("leaves JPEG dimensions unknown until the first scan", async () => {
    const incomplete = path.join(testDir, "incomplete.jpg");
    await fs.writeFile(
      incomplete,
      Buffer.from("ffd8ffc00011080280012803011100021100031100", "hex"),
    );
    await expect(probeMediaFile(incomplete, "image")).resolves.toEqual({});
    expect(runFfprobe).not.toHaveBeenCalled();
  });

  it.each([
    ["SOS at end", "ffda", { width: 296, height: 640 }],
    ["SOS with 2 trailing bytes", "ffda000c", { width: 296, height: 640 }],
    ["fill 0xFF before SOS at end", "ffffda", { width: 296, height: 640 }],
    ["EOI at end", "ffd9", { width: 296, height: 640 }],
  ] as const)("reads JPEG dimensions cleanly for %s", async (label, tailHex, expected) => {
    const file = path.join(testDir, `${label.replaceAll(" ", "-")}.jpg`);
    await fs.writeFile(
      file,
      Buffer.from(`ffd8ffc00011080280012803011100021100031100${tailHex}`, "hex"),
    );
    await expect(probeMediaFile(file, "image")).resolves.toEqual(expected);
    expect(runFfprobe).not.toHaveBeenCalled();
  });

  it("returns null without throwing when a JPEG segment header is truncated at prefix end", () => {
    const base = "ffd8ffc00011080280012803011100021100031100";
    expect(readImageMetadataFromPrefix(Buffer.from(`${base}ffe1`, "hex"))).toBeNull();
    expect(readImageMetadataFromPrefix(Buffer.from(`${base}ffe100`, "hex"))).toBeNull();
  });

  it.each([
    ["video/webm", "audio/webm"],
    ["video/mp4", "audio/mp4"],
  ] as const)(
    "identifies audio-only %s without admitting video with a soundtrack",
    async (containerMime, audioMime) => {
      const { probeAudioContainerMime } = await import("./media-probe.js");
      const audio = { index: 0, codec_type: "audio" };
      const video = { index: 1, codec_type: "video" };
      runFfprobe.mockResolvedValueOnce(JSON.stringify({ streams: [audio] }));
      await expect(probeAudioContainerMime(voicePath, containerMime)).resolves.toBe(audioMime);
      runFfprobe.mockResolvedValueOnce(JSON.stringify({ streams: [audio, video] }));
      await expect(probeAudioContainerMime(voicePath, containerMime)).resolves.toBeUndefined();
    },
  );

  it("returns audio duration from one bounded file probe", async () => {
    runFfprobe.mockResolvedValueOnce(JSON.stringify({ format: { duration: "12.3456" } }));

    await expect(probeMediaFile(songPath, "audio")).resolves.toEqual({
      durationMs: 12_346,
    });
    expect(runFfprobe).toHaveBeenCalledOnce();
    expect(runFfprobe).toHaveBeenCalledWith(
      [
        "-v",
        "error",
        "-protocol_whitelist",
        "fd",
        "-show_entries",
        "format=duration:stream=index,codec_type,codec_name,profile,pix_fmt,duration,width,height,sample_aspect_ratio:stream_disposition=default,attached_pic:stream_side_data=rotation",
        "-of",
        "json",
        "-fd",
        "0",
        "fd:",
      ],
      {
        stdinFile: expect.objectContaining({ source: expect.objectContaining({ path: songPath }) }),
        timeoutMs: expect.any(Number),
      },
    );
  });

  it.each([
    { rotation: undefined, width: 720, height: 1280 },
    { rotation: 0, width: 720, height: 1280 },
    { rotation: 45, width: 720, height: 1280 },
    { rotation: 90, width: 1280, height: 720 },
    { rotation: -90, width: 1280, height: 720 },
    { rotation: -180, width: 720, height: 1280 },
  ])("returns display dimensions for selected stream rotation $rotation", async (testCase) => {
    runFfprobe.mockResolvedValueOnce(
      JSON.stringify({
        format: { duration: "10" },
        streams: [
          {
            codec_type: "video",
            duration: "3.2",
            width: 720,
            height: 1280,
            side_data_list: [{ rotation: testCase.rotation }],
          },
        ],
      }),
    );

    await expect(probeMediaFile(clipPath, "video")).resolves.toEqual({
      durationMs: 3200,
      width: testCase.width,
      height: testCase.height,
    });
  });

  it.each([
    { sampleAspectRatio: "64:45", rotation: 0, width: 1024, height: 576 },
    { sampleAspectRatio: "64:45", rotation: -90, width: 576, height: 1024 },
    { sampleAspectRatio: "8:9", rotation: 0, width: 640, height: 576 },
    { sampleAspectRatio: "1:1", rotation: 0, width: 720, height: 576 },
    { sampleAspectRatio: "0:1", rotation: 0, width: 720, height: 576 },
    { sampleAspectRatio: "N/A", rotation: 0, width: 720, height: 576 },
  ])(
    "returns display dimensions for SAR $sampleAspectRatio at rotation $rotation",
    async (testCase) => {
      mockPalVideoProbe(testCase.sampleAspectRatio, testCase.rotation);
      const display = { width: testCase.width, height: testCase.height };
      await expect(probeMediaFile(clipPath, "video")).resolves.toEqual(display);
    },
  );

  it("keeps encoded dimensions and selected audio/video facts in one playback probe", async () => {
    runFfprobe.mockResolvedValueOnce(
      JSON.stringify({
        format: { duration: "3.25" },
        streams: [
          {
            index: 0,
            codec_type: "video",
            codec_name: "H264",
            disposition: { default: 0, attached_pic: 1 },
          },
          {
            index: 2,
            codec_type: "video",
            codec_name: "HEVC",
            profile: "Main 10",
            pix_fmt: "yuv420p10le",
            duration: "3",
            width: 1920,
            height: 1080,
            sample_aspect_ratio: "4:3",
            side_data_list: [{ rotation: 90 }],
            disposition: { default: 1, attached_pic: 0 },
          },
          {
            index: 3,
            codec_type: "audio",
            codec_name: "AAC",
            duration: "4",
            disposition: { default: 1, attached_pic: 0 },
          },
        ],
      }),
    );

    await expect(probePlaybackMediaFile(stdinFile, "video")).resolves.toEqual({
      durationMs: 4000,
      width: 1920,
      height: 1080,
      videoSampleAspectRatio: 4 / 3,
      videoRotation: 90,
      videoCodec: "hevc",
      videoProfile: "main 10",
      videoPixelFormat: "yuv420p10le",
      videoStreamIndex: 2,
      audioCodec: "aac",
      audioStreamIndex: 3,
    });
    expect(runFfprobe).toHaveBeenCalledOnce();
    expect(runFfprobe).toHaveBeenCalledWith(expect.arrayContaining(["-fd", "0", "fd:"]), {
      stdinFile,
    });
  });

  it.each([
    ["fd protocol missing", "fd:: Protocol not found"],
    [
      "fd option unrecognized",
      "Unrecognized option 'fd'.\nError splitting the argument list: Option not found",
    ],
    ["fd option value rejected", "Failed to set value '0' for option 'fd': Option not found"],
  ])(
    "falls back to pipe input when older ffprobe lacks fd support (%s)",
    async (_label, stderr) => {
      runFfprobe
        .mockRejectedValueOnce(Object.assign(new Error("ffprobe failed"), { stderr }))
        .mockResolvedValueOnce(JSON.stringify({ format: { duration: "2" } }));

      await expect(probePlaybackMediaFile(stdinFile, "audio")).resolves.toEqual({
        durationMs: 2000,
      });
      expect(runFfprobe).toHaveBeenNthCalledWith(
        2,
        expect.arrayContaining(["-protocol_whitelist", "pipe", "pipe:0"]),
        { stdinFile },
      );
    },
  );

  it.each([
    "Failed to set value '0' for option 'threads': Option not found",
    "Failed to set value '0' for option 'fdfoo': Option not found",
  ])("does not retry an unrelated ffprobe option failure: %s", async (stderr) => {
    runFfprobe.mockRejectedValue(Object.assign(new Error("ffprobe failed"), { stderr }));

    await expect(probePlaybackMediaFile(stdinFile, "audio")).resolves.toBeNull();
    expect(runFfprobe).toHaveBeenCalledOnce();
  });

  it("uses stream duration when the container duration is absent", async () => {
    runFfprobe.mockResolvedValueOnce(
      JSON.stringify({ streams: [{ codec_type: "audio", duration: "1.5" }] }),
    );

    await expect(probeMediaFile(voicePath, "audio")).resolves.toEqual({
      durationMs: 1500,
    });
  });

  it("omits invalid fields and treats every probe failure as unknown metadata", async () => {
    runFfprobe.mockResolvedValueOnce(
      JSON.stringify({
        format: { duration: "N/A" },
        streams: [{ codec_type: "video", width: 0, height: 720 }],
      }),
    );
    await expect(probeMediaFile(clipPath, "video")).resolves.toEqual({});

    runFfprobe.mockRejectedValueOnce(new Error("missing ffprobe"));
    await expect(probeMediaFile(clipPath, "video")).resolves.toEqual({});

    runFfprobe.mockResolvedValueOnce("{");
    await expect(probeMediaFile(clipPath, "video")).resolves.toEqual({});
  });
});

describe("probeMediaFilesWithinBudget", () => {
  it("caps concurrent probes and leaves excess results empty", async () => {
    const stdinFiles = await import("../process/command-stdin-file.js");
    using opens = vi.spyOn(stdinFiles, "openCommandStdinFile");
    const inputs = Array.from({ length: 10 }, () => ({
      filePath: songPath,
      kind: "audio" as const,
    }));
    const entered = createDeferred();
    const release = createDeferred();
    let active = 0;
    let maxActive = 0;
    runFfprobe.mockImplementation(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (active === 2) {
        entered.resolve();
      }
      await release.promise;
      active -= 1;
      return JSON.stringify({ format: { duration: "1" } });
    });

    const probing = probeMediaFilesWithinBudget(inputs, {
      budgetMs: 3000,
      concurrency: 2,
      maxProbes: 8,
    });
    try {
      await awaitGateBeforeSettlement(entered.promise, probing, "Two probes must run concurrently");
      expect(opens).toHaveBeenCalledTimes(2);
      release.resolve();
      const results = await probing;

      expect(maxActive).toBe(2);
      expect(runFfprobe).toHaveBeenCalledTimes(8);
      expect(results).toEqual([...Array.from({ length: 8 }, () => ({ durationMs: 1000 })), {}, {}]);
    } finally {
      release.resolve();
      await probing;
    }
  });

  it("keeps completed metadata when the shared batch budget expires", async () => {
    using _ = vi
      .spyOn(performance, "now")
      .mockReturnValueOnce(1000)
      .mockReturnValueOnce(1000)
      .mockReturnValue(4000);
    runFfprobe.mockResolvedValue(JSON.stringify({ format: { duration: "1" } }));
    const results = await probeMediaFilesWithinBudget(
      Array.from({ length: 4 }, () => ({ filePath: songPath, kind: "audio" as const })),
      { budgetMs: 3000, concurrency: 2, maxProbes: 8 },
    );
    expect(runFfprobe).toHaveBeenCalledTimes(2);
    expect(results).toEqual([{ durationMs: 1000 }, { durationMs: 1000 }, {}, {}]);
  });

  it.each([60_000, -60_000])(
    "keeps the batch budget through a %s ms wall-clock step",
    async (stepMs) => {
      let elapsedMs = 0;
      let offset = 0;
      using _ = vi.spyOn(Date, "now").mockImplementation(() => 1000 + elapsedMs + offset);
      using monotonicClock = vi.spyOn(performance, "now");
      monotonicClock.mockImplementation(() => elapsedMs);
      runFfprobe.mockImplementation(async () => {
        elapsedMs += 250;
        offset = stepMs;
        return JSON.stringify({ format: { duration: "1" } });
      });
      const results = await probeMediaFilesWithinBudget(
        Array.from({ length: 4 }, () => ({ filePath: songPath, kind: "audio" as const })),
        { budgetMs: 3000, concurrency: 2, maxProbes: 4 },
      );
      expect(results).toEqual(Array.from({ length: 4 }, () => ({ durationMs: 1000 })));
      expect(runFfprobe.mock.calls.map(([, options]) => options?.timeoutMs)).toEqual([
        3000, 3000, 2500, 2500,
      ]);
    },
  );
});

describe("probeVideoDimensions", () => {
  it("returns rotated anamorphic display dimensions through the buffer probe", async () => {
    const buffer = Buffer.from("video");
    mockPalVideoProbe("64:45", -90);

    await expect(probeVideoDimensions(buffer)).resolves.toEqual({ width: 576, height: 1024 });
    expect(runFfprobe).toHaveBeenCalledWith(
      [
        "-v",
        "error",
        "-protocol_whitelist",
        "pipe",
        "-show_entries",
        "format=duration:stream=index,codec_type,codec_name,profile,pix_fmt,duration,width,height,sample_aspect_ratio:stream_disposition=default,attached_pic:stream_side_data=rotation",
        "-of",
        "json",
        "pipe:0",
      ],
      { input: buffer },
    );
  });
});
