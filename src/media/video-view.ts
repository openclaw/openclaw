import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { resolveFfmpegBin, runFfprobe } from "./ffmpeg-exec.js";

const run = promisify(execFile);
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
    const end = Math.min(stop, start + 10, start + 8 / args.fps);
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
      const side = Math.min(
        args.resolution,
        Math.round(
          (960 * Math.min(video.width, video.height)) / Math.max(video.width, video.height),
        ),
      );
      const scale = video.width >= video.height ? `-2:${side}` : `${side}:-2`;
      const data = await decode([
        "-map",
        "0:v:0",
        "-vf",
        `fps=${args.fps}:round=up,scale=${scale}`,
        "-frames:v",
        "8",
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
    return {
      metadata: { ...metadata, start, end, cursor: end < stop ? end : undefined },
      frames,
      audio,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
