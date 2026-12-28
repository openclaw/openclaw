import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { extractErrorCode } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveFfmpegBin, runFfprobe } from "./ffmpeg-exec.js";

const run = promisify(execFile);
const log = createSubsystemLogger("media/video-view");

// FFmpeg writes a WAV header even when the selected interval is past the audio track.
function hasSamples(wav: Buffer): boolean {
  for (let pos = 12; pos + 8 <= wav.length;) {
    const size = wav.readUInt32LE(pos + 4);
    if (wav.toString("ascii", pos, pos + 4) === "data") {
      return size >= 2 && pos + 10 <= wav.length;
    }
    pos += 8 + size + (size & 1);
  }
  return false;
}
const unwritableTemp =
  "The Gateway temporary directory is missing or not writable. Fix TMPDIR on the Gateway host, then retry.";
const storageAdvice: Partial<Record<string, string>> = {
  ENOSPC: "Gateway temporary storage is full. Free disk space on the Gateway host, then retry.",
  EDQUOT: "Gateway disk quota is exhausted. Free disk space on the Gateway host, then retry.",
  EACCES: unwritableTemp,
  EPERM: unwritableTemp,
  EROFS: unwritableTemp,
  ENOENT: unwritableTemp,
  ENOTDIR: unwritableTemp,
};
const request = z.strictObject({
  source_ref: z.string().min(1),
  start: z.number().nonnegative().default(0),
  end: z.number().positive().optional(),
  fps: z.number().min(0.25).max(4).default(1),
  modalities: z
    .array(z.enum(["frames", "audio"]))
    .max(2)
    .optional(),
  resolution: z.number().int().min(64).max(720).default(360),
  cursor: z.number().nonnegative().optional(),
});
const probe = z.object({
  format: z.object({
    duration: z.coerce.number().positive(),
    start_time: z.coerce.number().catch(0),
  }),
  streams: z.array(
    z.object({
      codec_type: z.string(),
      width: z.number().optional(),
      height: z.number().optional(),
    }),
  ),
});

export async function readVideoPage(
  bytes: Buffer,
  params: unknown,
  audioEnabled: boolean,
  signal: AbortSignal,
) {
  const args = request.parse(params);
  const start = args.cursor ?? args.start;
  const modes = args.modalities ?? (audioEnabled ? ["frames", "audio"] : ["frames"]);
  if (start < args.start || (args.end !== undefined && start >= args.end)) {
    throw new Error("Invalid video time range");
  }
  if (modes.includes("audio") && !audioEnabled) {
    throw new Error("The current model does not accept audio");
  }
  signal.throwIfAborted();
  // Subprocess errors name host paths; replace them with something the reader can act on.
  const explain = (message: string) => (error: unknown) => {
    signal.throwIfAborted();
    if (error instanceof Error && /^ff(mpeg|probe) not found/.test(error.message)) {
      throw error;
    }
    throw new Error(message);
  };
  const unprepared = (error: unknown) =>
    explain(
      `Could not prepare this video for inspection. ${storageAdvice[extractErrorCode(error) ?? ""] ?? "Try again."}`,
    )(error);
  const dir = await mkdtemp(path.join(tmpdir(), "openclaw-video-view-")).catch(unprepared);
  try {
    const file = path.join(dir, "input");
    await writeFile(file, bytes, { signal, mode: 0o600 }).catch(unprepared);
    const input = [
      "-v",
      "error",
      "-protocol_whitelist",
      "file",
      "-format_whitelist",
      "mov,matroska,webm",
    ];
    const { format, streams } = await runFfprobe(
      [
        ...input,
        "-show_entries",
        "format=duration,start_time:stream=codec_type,width,height",
        "-of",
        "json",
        file,
      ],
      { timeoutMs: 5000, maxBufferBytes: 65536, signal },
    )
      .then((raw) => probe.parse(JSON.parse(raw)))
      .catch(explain("Could not read this video. Attach an MP4, MOV, MKV, or WebM export."));
    const video = streams.find((s) => s.codec_type === "video");
    if (!video?.width || !video.height || video.width * video.height > 16_777_216) {
      throw new Error("Unsupported video dimensions");
    }
    const hasAudio = streams.some((s) => s.codec_type === "audio");
    const metadata = {
      duration: format.duration,
      width: video.width,
      height: video.height,
      hasAudio,
    };
    const frames: { time: number; data: string }[] = [];
    if (!modes.length) {
      return { metadata, frames };
    }
    const stop = Math.min(format.duration, args.end ?? format.duration);
    if (start >= stop) {
      throw new Error("Requested range is outside the video");
    }
    // Bound even high-entropy PNG pages, not only typical compressed frames.
    const short = Math.min(video.width, video.height);
    const long = Math.max(video.width, video.height);
    const side = Math.min(args.resolution, Math.floor((960 * short) / long));
    if (side < 1) {
      throw new Error("Unsupported video aspect ratio");
    }
    const frameBytes = (Math.ceil((side * long) / short) + 2) * side * 4 + 4096;
    const frameLimit = Math.min(8, Math.floor((4 * 1024 * 1024) / frameBytes));
    const end = Math.min(stop, start + 10, start + frameLimit / args.fps);
    const decode = async (seek: string[], output: string[]) => {
      signal.throwIfAborted();
      return await run(
        resolveFfmpegBin(),
        [
          ...input,
          "-nostdin",
          "-threads",
          "1",
          ...seek,
          "-t",
          String(end - start),
          ...output,
          "pipe:1",
        ],
        { encoding: "buffer", timeout: 10000, maxBuffer: 4 * 1024 * 1024, signal },
      ).catch(
        explain(
          "Could not decode this interval. Request a shorter range or attach a re-exported MP4 or WebM copy.",
        ),
      );
    };
    if (modes.includes("frames")) {
      const scale = video.width >= video.height ? `-2:${side}` : `${side}:-2`;
      // Keep container timestamps so the interval is checked against each picture's own time.
      // Request times count from the container start when that start is positive.
      const base = Math.max(0, format.start_time);
      const from = base + start;
      const bucket = (time: string) => `floor((${time}-${from}+0.001)*${args.fps})`;
      // settb=AVTB puts pts in microseconds. Keep the requested range half-open.
      const inside = `gte(pts,${Math.round(from * 1e6)})*lt(pts,${Math.round((base + end) * 1e6)})`;
      const { stdout: data, stderr: printed } = await decode(
        ["-ss", String(start), "-i", file, "-copyts"],
        [
          "-map",
          "0:v:0",
          "-vf",
          // Take the first picture of each sample period, record its time, then renumber so
          // the PNG pipe neither drops the time nor pads gaps with duplicate pictures.
          // `select` owns the exact bounds; `trim` only stops decoding early.
          `settb=AVTB,trim=end=${base + end + 1},select='${inside}*(eq(selected_n,0)+gt(${bucket("t")},${bucket("prev_selected_t")}))',scale=${scale},metadata=mode=add:key=sampled:value=1,metadata=mode=print:file='pipe\\:2',setpts=N/${args.fps}/TB`,
          "-r",
          String(args.fps),
          "-frames:v",
          String(frameLimit),
          "-pix_fmt",
          "rgb24",
          "-f",
          "image2pipe",
          "-c:v",
          "png",
        ],
      );
      // `settb` makes each printed pts the decoded timestamp in microseconds.
      const times = Array.from(
        printed.toString("utf8").matchAll(/^frame:\d+\s+pts:(-?\d+)/gm),
        (match) => Math.round(Number(match[1]) - base * 1e6) / 1e6,
      );
      let index = 0;
      // PNG chunks carry their own lengths; never split on bytes inside compressed pixels.
      for (let offset = 0; offset < data.length;) {
        const first = offset;
        offset += 8;
        for (;;) {
          const last = data.toString("ascii", offset + 4, offset + 8) === "IEND";
          offset += 12 + data.readUInt32BE(offset);
          if (offset > data.length) {
            throw new Error("Incomplete video frame");
          }
          if (last) {
            break;
          }
        }
        const time = times[index++];
        if (time === undefined) {
          throw new Error("Incomplete video frame");
        }
        frames.push({ time, data: data.toString("base64", first, offset) });
      }
    }
    const audio =
      hasAudio && modes.includes("audio")
        ? // Seek on the output and pad from zero: a container seek follows the video index
          // and would drop earlier sound, and a late audio track must keep its delay.
          await decode(
            ["-i", file, "-ss", String(start)],
            [
              "-map",
              "0:a:0",
              "-af",
              "aresample=first_pts=0",
              "-ac",
              "1",
              "-ar",
              "16000",
              "-c:a",
              "pcm_s16le",
              "-f",
              "wav",
            ],
          ).then(({ stdout }) => stdout)
        : undefined;
    const samples = audio && hasSamples(audio) ? audio : undefined;
    return {
      metadata: {
        ...metadata,
        start,
        end,
        cursor: end < stop ? end : undefined,
        ...(modes.includes("frames") && !frames.length ? { intervalHasVideoFrames: false } : {}),
        ...(modes.includes("audio") ? { intervalHasAudioSamples: Boolean(samples) } : {}),
      },
      frames,
      audio: samples,
    };
  } finally {
    // A cleanup failure must not replace the result or the cancellation.
    await rm(dir, { recursive: true, force: true }).catch(() =>
      log.warn("temporary video cleanup failed"),
    );
  }
}
