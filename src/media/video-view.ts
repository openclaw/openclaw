import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { resolveFfmpegBin, runFfprobe } from "./ffmpeg-exec.js";

const run = promisify(execFile);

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
  format: z.object({ duration: z.coerce.number().positive() }),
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
  const dir = await mkdtemp(path.join(tmpdir(), "openclaw-video-view-"));
  try {
    const file = path.join(dir, "input");
    await writeFile(file, bytes, { signal, mode: 0o600 });
    const input = [
      "-v",
      "error",
      "-protocol_whitelist",
      "file",
      "-format_whitelist",
      "mov,matroska,webm",
    ];
    const raw = await runFfprobe(
      [
        ...input,
        "-show_entries",
        "format=duration:stream=codec_type,width,height",
        "-of",
        "json",
        file,
      ],
      { timeoutMs: 5000, maxBufferBytes: 65536 },
    );
    const { format, streams } = probe.parse(JSON.parse(raw));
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
    const decode = async (output: string[]) => {
      signal.throwIfAborted();
      const { stdout } = await run(
        resolveFfmpegBin(),
        [
          ...input,
          "-nostdin",
          "-threads",
          "1",
          "-ss",
          String(start),
          "-i",
          file,
          "-t",
          String(end - start),
          ...output,
          "pipe:1",
        ],
        { encoding: "buffer", timeout: 10000, maxBuffer: 4 * 1024 * 1024, signal },
      );
      return stdout;
    };
    if (modes.includes("frames")) {
      const scale = video.width >= video.height ? `-2:${side}` : `${side}:-2`;
      const data = await decode([
        "-map",
        "0:v:0",
        "-vf",
        `fps=${args.fps}:round=up,scale=${scale}`,
        "-frames:v",
        String(frameLimit),
        "-pix_fmt",
        "rgb24",
        "-f",
        "image2pipe",
        "-c:v",
        "png",
      ]);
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
        frames.push({
          time: start + frames.length / args.fps,
          data: data.toString("base64", first, offset),
        });
      }
    }
    const audio =
      hasAudio && modes.includes("audio")
        ? await decode([
            "-map",
            "0:a:0",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-c:a",
            "pcm_s16le",
            "-f",
            "wav",
          ])
        : undefined;
    const samples = audio && hasSamples(audio) ? audio : undefined;
    return {
      metadata: {
        ...metadata,
        start,
        end,
        cursor: end < stop ? end : undefined,
        ...(modes.includes("audio") ? { intervalHasAudioSamples: Boolean(samples) } : {}),
      },
      frames,
      audio: samples,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
