import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { readFileWithinRoot } from "openclaw/plugin-sdk/file-access-runtime";
import { resolveFfmpegBin } from "openclaw/plugin-sdk/media-ffmpeg";

const exec = promisify(execFile);
const sampleRate = 16000;

export async function sampleVideo(
  rootDir: string,
  relativePath: string,
  start: number,
  duration: number,
  fps: number,
  signal?: AbortSignal,
) {
  if (
    !Number.isFinite(start) ||
    start < 0 ||
    start > 86400 ||
    !Number.isFinite(duration) ||
    duration <= 0 ||
    duration > 10 ||
    !Number.isFinite(fps) ||
    fps < 0.1 ||
    fps > 4 ||
    Math.ceil(duration * fps) > 8
  ) {
    throw new Error("Request up to 10 seconds and at most eight frames.");
  }
  if (
    !/\.mp4$/i.test(relativePath) ||
    path.isAbsolute(relativePath) ||
    relativePath.includes(":") ||
    relativePath.split(/[\\/]/u).includes("..")
  ) {
    throw new Error("Expected a workspace-relative MP4 path.");
  }
  signal?.throwIfAborted();
  const bin = resolveFfmpegBin();
  const { buffer } = await readFileWithinRoot({
    rootDir,
    relativePath,
    maxBytes: 32 * 1024 * 1024,
  });
  const dir = await mkdtemp(path.join(os.tmpdir(), "oc-video-"));
  const file = path.join(dir, "clip.mp4");
  try {
    await writeFile(file, buffer, { mode: 0o600, flag: "wx", signal });
    const decode = async (offset: number, args: string[]) => {
      signal?.throwIfAborted();
      try {
        const { stdout } = await exec(
          bin,
          [
            "-nostdin",
            "-loglevel",
            "error",
            "-max_alloc",
            "67108864",
            "-threads",
            "1",
            "-protocol_whitelist",
            "file",
            "-f",
            "mov",
            "-enable_drefs",
            "0",
            "-ss",
            String(offset),
            "-i",
            file,
            "-t",
            String(duration - (offset - start)),
            ...args,
            "pipe:1",
          ],
          { encoding: "buffer", maxBuffer: 512 * 1024, timeout: 10000, windowsHide: true, signal },
        );
        return stdout;
      } catch (error) {
        signal?.throwIfAborted();
        if (
          args.includes("0:a:0?") &&
          error instanceof Error &&
          "stderr" in error &&
          Buffer.isBuffer(error.stderr) &&
          /^(?:\[[^\r\n]*\] )?Output file(?: #0)? does not contain any stream\.?\r?$/m.test(
            error.stderr.toString(),
          )
        ) {
          return Buffer.alloc(0);
        }
        throw new Error(
          "Unable to decode the requested MP4 interval. Check the time range or export the clip as H.264/AAC MP4 and retry.",
          { cause: error },
        );
      }
    };
    const frames = [];
    for (let i = 0; i < Math.ceil(duration * fps); i++) {
      const time = start + i / fps;
      const data = await decode(time, [
        "-map",
        "0:V:0",
        "-frames:v",
        "1",
        "-vf",
        "scale=640:640:force_original_aspect_ratio=decrease",
        "-c:v",
        "mjpeg",
        "-f",
        "image2pipe",
      ]);
      if (!data.length) {
        break;
      }
      frames.push({ time, data });
    }
    if (!frames.length) {
      throw new Error(
        "No video frames in the requested interval. Choose a start time inside the clip and retry.",
      );
    }
    const wav = await decode(start, [
      "-map",
      "0:a:0?",
      "-vn",
      "-sn",
      "-dn",
      "-af",
      `aresample=${sampleRate}:async=1:first_pts=0`,
      "-ac",
      "1",
      "-bitexact",
      "-c:a",
      "pcm_s16le",
      "-f",
      "wav",
    ]);
    const audio = wav.length > 44 ? wav : undefined;
    if (audio) {
      if (audio.toString("ascii", 0, 4) !== "RIFF" || audio.toString("ascii", 36, 40) !== "data") {
        throw new Error(
          "Could not read the soundtrack. Export the clip as MP4 with AAC audio or remove the audio track for a frame-only review, then retry.",
        );
      }
      audio.writeUInt32LE(audio.length - 8, 4);
      audio.writeUInt32LE(audio.length - 44, 40);
    }
    return { frames, audio, audioSeconds: audio ? (audio.length - 44) / (2 * sampleRate) : 0 };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
