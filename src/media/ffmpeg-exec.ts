import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { resolveSystemBin } from "../infra/resolve-system-bin.js";
import { runExec, type RunExecOptions } from "../process/exec.js";
import {
  MEDIA_FFMPEG_MAX_BUFFER_BYTES,
  MEDIA_FFMPEG_TIMEOUT_MS,
  MEDIA_FFPROBE_TIMEOUT_MS,
} from "./ffmpeg-limits.js";

type MediaExecOptions = Pick<RunExecOptions, "stdinFile" | "stdinFileDescriptor"> & {
  timeoutMs?: number;
  maxBufferBytes?: number;
  input?: Buffer | string;
};

function resolveExecOptions(
  defaultTimeoutMs: number,
  options: MediaExecOptions | undefined,
): RunExecOptions {
  return {
    input: options?.input,
    stdinFile: options?.stdinFile,
    stdinFileDescriptor: options?.stdinFileDescriptor,
    logOutput: false,
    maxBuffer: options?.maxBufferBytes ?? MEDIA_FFMPEG_MAX_BUFFER_BYTES,
    timeoutMs: options?.timeoutMs ?? defaultTimeoutMs,
  };
}

function requireSystemBin(name: string): string {
  const resolved = resolveSystemBin(name, { trust: "standard" });
  if (!resolved) {
    const hint =
      process.platform === "darwin"
        ? "e.g. brew install ffmpeg"
        : "e.g. apt install ffmpeg / dnf install ffmpeg";
    throw new Error(
      `${name} not found in trusted system directories. ` +
        `Install it via your system package manager (${hint}).`,
    );
  }
  return resolved;
}

export function resolveFfmpegBin(): string {
  return requireSystemBin("ffmpeg");
}

export async function runFfprobe(args: string[], options?: MediaExecOptions): Promise<string> {
  const { stdout } = await runExec(
    requireSystemBin("ffprobe"),
    args,
    resolveExecOptions(
      resolveTimeoutMs("media.ffmpeg-limits.media-ffprobe", MEDIA_FFPROBE_TIMEOUT_MS),
      options,
    ),
  );
  return stdout;
}

export async function runFfmpeg(args: string[], options?: MediaExecOptions): Promise<string> {
  const { stdout } = await runExec(
    resolveFfmpegBin(),
    args,
    resolveExecOptions(
      resolveTimeoutMs("media.ffmpeg-limits.media-ffmpeg", MEDIA_FFMPEG_TIMEOUT_MS),
      options,
    ),
  );
  return stdout;
}

export function parseFfprobeCodecAndSampleRate(stdout: string): {
  codec: string | null;
  sampleRateHz: number | null;
} {
  const [codec, sampleRate] = stdout
    .trim()
    .split(/[,\r\n]+/, 2)
    .map((field) => normalizeLowercaseStringOrEmpty(field));
  const sampleRateHz = sampleRate && /^\d+$/.test(sampleRate) ? Number(sampleRate) : 0;
  return {
    codec: codec || null,
    sampleRateHz: Number.isSafeInteger(sampleRateHz) && sampleRateHz > 0 ? sampleRateHz : null,
  };
}
