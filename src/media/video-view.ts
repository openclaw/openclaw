import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { extractErrorCode } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { runFfmpegBuffered, runFfprobe } from "./ffmpeg-exec.js";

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
  "The Gateway temporary directory is missing or not writable. Fix TMPDIR (TEMP or TMP on Windows) on the Gateway host, then retry.";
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
    format_name: z.string(),
    // Files written without seeking, such as live WebM recordings, record no duration.
    duration: z.coerce.number().positive().optional().catch(undefined),
    start_time: z.coerce.number().catch(0),
  }),
  streams: z.array(
    z.object({
      index: z.number(),
      codec_type: z.string(),
      width: z.number().optional(),
      height: z.number().optional(),
      disposition: z.object({ attached_pic: z.number() }).optional(),
    }),
  ),
});
// Decoded PTS are whole microseconds, so rounding a bound up keeps `>=` and `<` exact.
// The slack of one nanosecond only absorbs binary float noise.
const micros = (seconds: number) => Math.ceil(seconds * 1e6 - 0.001);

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
    throw new Error(
      "Video sound is unavailable: Audio recordings is off or the current model does not accept audio. Request frames only.",
    );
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
        "format=format_name,duration,start_time:stream=index,codec_type,width,height:stream_disposition=attached_pic",
        "-of",
        "json",
        file,
      ],
      { timeoutMs: 5000, maxBufferBytes: 65536, signal },
    )
      .then((raw) => probe.parse(JSON.parse(raw)))
      .catch(explain("Could not read this video. Attach an MP4, MOV, MKV, or WebM export."));
    // Cover art is also a video stream; size and pictures must come from the same moving one.
    const video = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
    if (!video?.width || !video.height || video.width * video.height > 16_777_216) {
      throw new Error(
        "Unsupported video dimensions. Export the video at 16,777,216 pixels or fewer (for example 1920x1080), then ask the user to attach the new file.",
      );
    }
    if (format.duration === undefined) {
      throw new Error(
        "This video does not record its duration, so a time range cannot be read. Re-export it to a file, for example `ffmpeg -i input.webm -c copy output.webm` (keep the original extension), then ask the user to attach the new file.",
      );
    }
    const hasAudio = streams.some((s) => s.codec_type === "audio");
    // Request times, frame times, sound and duration all count from a positive container start.
    const base = Math.max(0, format.start_time);
    let duration = format.duration;
    let durationIsUpperBound = false;
    if (base > 0 && format.format_name.startsWith("matroska")) {
      // FFmpeg stores the last end timestamp as Matroska duration; other writers store a length.
      // Only the tail decides which, so seek past both readings instead of listing every packet.
      // A long keyframe gap can still exceed the probe limits. The stored value is never shorter
      // than the clip under either reading, so keep it as a bound and let the interval decode.
      const packets = await runFfprobe(
        [
          ...input,
          "-read_intervals",
          `${base + duration}%`,
          "-show_entries",
          "packet=pts_time,duration_time",
          "-of",
          "csv=p=0",
          file,
        ],
        { timeoutMs: 5000, maxBufferBytes: 4 * 1024 * 1024, signal },
      ).catch(() => {
        signal.throwIfAborted();
        return undefined;
      });
      if (packets === undefined) {
        durationIsUpperBound = true;
      } else {
        const lastEnd = packets.split("\n").reduce((max, line) => {
          const [pts, length] = line.split(",").map(Number);
          return Number.isFinite(pts) ? Math.max(max, pts! + (length || 0)) : max;
        }, 0);
        if (Math.abs(duration - lastEnd) < Math.abs(duration + base - lastEnd)) {
          duration = micros(duration - base) / 1e6;
        }
      }
    }
    const metadata = {
      duration,
      ...(durationIsUpperBound ? { durationIsUpperBound } : {}),
      width: video.width,
      height: video.height,
      hasAudio,
    };
    const frames: { time: number; data: string }[] = [];
    if (!modes.length) {
      return { metadata, frames };
    }
    const stop = Math.min(duration, args.end ?? duration);
    if (start >= stop) {
      throw new Error("Requested range is outside the video");
    }
    const withFrames = modes.includes("frames");
    // Bound even high-entropy PNG pages, not only typical compressed frames.
    const short = Math.min(video.width, video.height);
    const long = Math.max(video.width, video.height);
    const side = Math.min(args.resolution, Math.floor((960 * short) / long));
    if (withFrames && side < 1) {
      throw new Error(
        "Unsupported video aspect ratio. The long side can be at most 960 times the short side. Crop or pad the video (for example to 16:9), then ask the user to attach the new file.",
      );
    }
    const frameBytes = (Math.ceil((side * long) / short) + 2) * side * 4 + 4096;
    const frameLimit = Math.min(8, Math.floor((4 * 1024 * 1024) / frameBytes));
    const end = Math.min(stop, start + 10, withFrames ? start + frameLimit / args.fps : stop);
    const decode = async (seek: string[], output: string[]) => {
      signal.throwIfAborted();
      return await runFfmpegBuffered(
        [...input, "-nostdin", "-threads", "1", ...seek, ...output, "pipe:1"],
        { signal, timeoutMs: 10000, maxBufferBytes: 4 * 1024 * 1024 },
      ).catch(
        explain(
          "Could not decode this interval. Request a shorter range or attach a re-exported MP4 or WebM copy.",
        ),
      );
    };
    if (withFrames) {
      const scale = video.width >= video.height ? `-2:${side}` : `${side}:-2`;
      // Keep container timestamps so the interval is checked against each picture's own time.
      const from = base + start;
      const origin = Math.round(base * 1e6);
      const bucket = (time: string) => `floor((${time}-${from}+0.001)*${args.fps})`;
      // settb=AVTB puts pts in microseconds. Keep the requested range half-open.
      const inside = `gte(pts,${origin + micros(start)})*lt(pts,${origin + micros(end)})`;
      const { stdout: data, stderr: printed } = await decode(
        ["-ss", String(start), "-i", file, "-copyts"],
        [
          "-map",
          `0:${video.index}`,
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
        (match) => (Number(match[1]) - origin) / 1e6,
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
    // A late track is padded from zero, so its WAV cannot show whether the source reaches this
    // interval. Matroska states a zero stream start for late tracks; use the first packet's time.
    const soundStartsBeforeEnd = async () => {
      const first = await runFfprobe(
        [
          ...input,
          "-select_streams",
          "a:0",
          "-read_intervals",
          "%+#1",
          "-show_entries",
          "packet=pts_time",
          "-of",
          "csv=p=0",
          file,
        ],
        { timeoutMs: 5000, maxBufferBytes: 65536, signal },
      ).catch(explain("Could not read this video's sound. Request frames only."));
      return (Number.parseFloat(first) || 0) - format.start_time < end;
    };
    const readSound = async () =>
      hasAudio && modes.includes("audio") && (await soundStartsBeforeEnd())
        ? // Seek on the output and pad from zero: a container seek follows the video index
          // and would drop earlier sound, and a late audio track must keep its delay.
          await decode(
            ["-i", file, "-ss", String(start)],
            [
              "-t",
              String(end - start),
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
    let audio: Buffer | undefined;
    let audioUnavailable: string | undefined;
    try {
      audio = await readSound();
    } catch (error) {
      signal.throwIfAborted();
      if (!withFrames) {
        throw error;
      }
      audioUnavailable =
        "The sound could not be decoded, so this page has frames only. If the sound is needed, ask the user to attach a re-exported MP4 or WebM copy with AAC or Opus audio.";
    }
    const samples = audio && hasSamples(audio) ? audio : undefined;
    return {
      metadata: {
        ...metadata,
        start,
        end,
        cursor: end < stop ? end : undefined,
        ...(withFrames && !frames.length ? { intervalHasVideoFrames: false } : {}),
        ...(audioUnavailable
          ? { audioUnavailable }
          : modes.includes("audio")
            ? { intervalHasAudioSamples: Boolean(samples) }
            : {}),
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
