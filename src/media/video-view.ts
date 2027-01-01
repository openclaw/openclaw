import fs from "node:fs/promises";
import path from "node:path";
import { withTempWorkspace } from "@openclaw/fs-safe/temp";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import { runCommandBuffered } from "../process/exec.js";
import { resolveFfmpegBin, resolveFfprobeBin } from "./ffmpeg-exec.js";

const MAX_FRAMES = 8;
const MAX_SOUND_SECONDS = 30;
const MAX_PIXELS = 16_777_216;
const LOCAL_VIDEO = "-v error -protocol_whitelist file -format_whitelist mov,matroska,webm";
const PROBE =
  "-show_entries format=duration:stream=codec_type,width,height:stream_disposition=attached_pic -of json";

const WAV_HEADER_BYTES = 44;

class VideoViewError extends Error {}

type VideoPart = {
  summary: string;
  frames: { time: number; data: string }[];
  sound?: Buffer;
};

async function run(argv: string[], signal: AbortSignal, timeoutMs: number): Promise<string> {
  const result = await runCommandBuffered(argv, { signal, timeoutMs });
  signal.throwIfAborted();
  if (result.termination === "timeout") {
    throw new VideoViewError("Decoding took too long. Ask for a shorter part.");
  }
  if (result.code !== 0) {
    throw new VideoViewError("This video could not be decoded. Ask for an MP4 copy.");
  }
  return result.stdout.toString("utf8");
}

async function decodePart(
  bytes: Buffer,
  request: { show: "frames" | "sound"; start: number; end?: number; fps: number },
  signal: AbortSignal,
  config?: OpenClawConfig,
): Promise<VideoPart> {
  const timeoutMs = resolveTimeoutMs("video-view", 30_000, config);
  const { show, start, fps } = request;
  return await withTempWorkspace(
    { rootDir: resolvePreferredOpenClawTmpDir(), prefix: "openclaw-video-view-" },
    async ({ dir }) => {
      const input = path.join(dir, "input");
      await fs.writeFile(input, bytes, { signal, mode: 0o600 });
      const probed = JSON.parse(
        await run(
          [resolveFfprobeBin(), ...`${LOCAL_VIDEO} ${PROBE}`.split(" "), input],
          signal,
          timeoutMs,
        ),
      ) as {
        format?: { duration?: string };
        streams?: {
          codec_type?: string;
          width?: number;
          height?: number;
          disposition?: { attached_pic?: number };
        }[];
      };
      const video = probed.streams?.find(
        (stream) => stream.codec_type === "video" && stream.disposition?.attached_pic !== 1,
      );
      const hasSound = probed.streams?.some((stream) => stream.codec_type === "audio") === true;
      if (
        !video?.width ||
        !video.height ||
        (show === "frames" && video.width * video.height > MAX_PIXELS)
      ) {
        throw new VideoViewError("This video cannot be decoded. Ask for an MP4 copy up to 4K.");
      }
      if (show === "sound" && !hasSound) {
        throw new VideoViewError("This video has no sound.");
      }
      const duration = Number(probed.format?.duration) || undefined;
      const stop = Math.min(request.end ?? Infinity, duration ?? Infinity);
      const end = Math.min(
        stop,
        start + (show === "frames" ? MAX_FRAMES / fps : MAX_SOUND_SECONDS),
      );
      const [output, file] =
        show === "frames"
          ? [
              // Take the first real frame of each 1/fps step and name it by its time in ms.
              `-map 0:V:0 -frames:v ${MAX_FRAMES} -vf select='isnan(prev_selected_t)+gt(floor(t*${fps}+0.001),floor(prev_selected_t*${fps}+0.001))',settb=1/1000,scale=640:640:force_original_aspect_ratio=decrease -vsync passthrough -enc_time_base 1:1000 -frame_pts 1`,
              "frame-%d.png",
            ]
          : ["-map 0:a:0 -ac 1 -ar 16000 -c:a pcm_s16le -fflags +bitexact", "sound.wav"];
      if (end > start) {
        const seek = `${LOCAL_VIDEO} -nostdin -threads 1 -ss ${start} -i`;
        await run(
          [
            resolveFfmpegBin(),
            // Stream dimensions can change after probing. Bound the decoder before scaling.
            ...(show === "frames" ? ["-max_pixels", String(MAX_PIXELS)] : []),
            ...seek.split(" "),
            input,
            // An input-side limit would count from the first frame, not from the seek position.
            "-t",
            String(end - start),
            ...output.split(" "),
            path.join(dir, file),
          ],
          signal,
          timeoutMs,
        );
      }
      const frames: VideoPart["frames"] = [];
      const files = await fs.readdir(dir);
      const times = files.flatMap((name) => /^frame-(\d+)\.png$/.exec(name)?.[1] ?? []).map(Number);
      for (const ms of times.toSorted((a, b) => a - b)) {
        const data = await fs.readFile(path.join(dir, `frame-${ms}.png`), "base64");
        frames.push({ time: start + ms / 1000, data });
      }
      const sound = files.includes("sound.wav")
        ? await fs.readFile(path.join(dir, "sound.wav"))
        : undefined;
      if (!frames.length && (sound?.length ?? 0) <= WAV_HEADER_BYTES) {
        const hint =
          duration && start >= duration
            ? `This video is ${duration.toFixed(1)}s long. Use an earlier start.`
            : "Try a different or longer range.";
        throw new VideoViewError(`Nothing to show at ${start}s. ${hint}`);
      }
      const length = duration ? `${duration.toFixed(1)}s` : "unknown length";
      if (sound) {
        // Mono 16 kHz signed 16-bit PCM gives duration, not the source track's start.
        const seconds = (sound.length - WAV_HEADER_BYTES) / 32000;
        const requested = request.end === undefined ? "the end" : `${request.end}s`;
        const next = end < stop ? ` For more, call again with start=${end}.` : "";
        return {
          summary: `${length} video. Requested from ${start}s through ${requested}. Inspected ${start}s through ${end}s. Decoded to ${seconds.toFixed(1)}s of audio.${next}`,
          frames,
          sound,
        };
      }
      const more =
        end < stop && (duration || frames.length === MAX_FRAMES)
          ? ` For more, call again with start=${end}.`
          : "";
      return {
        summary: `${length} video ${hasSound ? "with" : "without"} sound. This is ${start}s to ${Number.isFinite(end) ? `${end}s` : "the end"}.${more}`,
        frames,
        sound,
      };
    },
  );
}

/** Decodes frames or sound from part of a local video. Errors never carry local paths. */
export async function readVideoPart(
  ...[bytes, request, signal, config]: Parameters<typeof decodePart>
): Promise<VideoPart> {
  if (request.end !== undefined && request.end <= request.start) {
    throw new VideoViewError("end must be later than start.");
  }
  // A missing binary reports its own install steps, so keep it outside the redaction below.
  resolveFfprobeBin();
  resolveFfmpegBin();
  try {
    return await decodePart(bytes, request, signal, config);
  } catch (error) {
    signal.throwIfAborted();
    throw error instanceof VideoViewError
      ? error
      : new Error("The Gateway could not prepare this video. Check its free disk space.");
  }
}
