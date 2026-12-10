import type { MediaKind } from "@openclaw/media-core/constants";
import {
  asPositiveSafeInteger as parsePositiveInteger,
  asSafeIntegerInRange,
} from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord as readRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { openLocalFileSafely } from "../infra/fs-safe.js";
import {
  bindCommandStdinFile,
  openCommandStdinFile,
  type CommandStdinFile,
} from "../process/command-stdin-file.js";
import { runFfprobe } from "./ffmpeg-exec.js";
import { readImageMetadataFromPrefix } from "./image-header-metadata.js";

export type MediaProbeKind = Extract<MediaKind, "audio" | "video">;

/** Best-effort duration and display dimensions from one bounded ffprobe invocation. */
export type MediaProbeResult = {
  durationMs?: number;
  width?: number;
  height?: number;
};

/** Encoded stream dimensions and codec facts used to validate playback renditions. */
export type PlaybackMediaProbeResult = MediaProbeResult & {
  audioCodec?: string;
  audioStreamIndex?: number;
  videoCodec?: string;
  videoPixelFormat?: string;
  videoProfile?: string;
  videoRotation?: number;
  videoSampleAspectRatio?: number;
  videoStreamIndex?: number;
};

function parseDurationMs(value: unknown): number | undefined {
  if (typeof value !== "number" && typeof value !== "string") {
    return undefined;
  }
  const seconds = typeof value === "number" ? value : Number(value.trim());
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return undefined;
  }
  return parsePositiveInteger(Math.round(seconds * 1000));
}

function selectPlaybackStream(
  streams: readonly Record<string, unknown>[],
  codecType: "audio" | "video",
): Record<string, unknown> | undefined {
  const candidates = streams.filter((stream) => {
    if (stream.codec_type !== codecType) {
      return false;
    }
    const disposition = readRecord(stream.disposition);
    return codecType !== "video" || disposition?.attached_pic !== 1;
  });
  return (
    candidates.find((stream) => readRecord(stream.disposition)?.default === 1) ?? candidates[0]
  );
}

function parseFfprobeMediaMetadata(
  stdout: string,
  kind: MediaProbeKind,
): PlaybackMediaProbeResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const root = readRecord(parsed);
  if (!root) {
    return null;
  }
  const format = readRecord(root.format);
  const streams = (Array.isArray(root.streams) ? root.streams : [])
    .map(readRecord)
    .filter((stream): stream is Record<string, unknown> => Boolean(stream));
  const audioStream = selectPlaybackStream(streams, "audio");
  const videoStream = selectPlaybackStream(streams, "video");
  const selectedDurations = (kind === "video" ? [videoStream, audioStream] : [audioStream])
    .map((stream) => parseDurationMs(stream?.duration))
    .filter((duration): duration is number => duration !== undefined);
  const durationMs =
    (selectedDurations.length > 0 ? Math.max(...selectedDurations) : undefined) ??
    parseDurationMs(format?.duration);
  const width = parsePositiveInteger(videoStream?.width);
  const height = parsePositiveInteger(videoStream?.height);
  const [sarWidth, sarHeight] =
    typeof videoStream?.sample_aspect_ratio === "string"
      ? videoStream.sample_aspect_ratio
          .split(":")
          .map((value) => parsePositiveInteger(Number(value)))
      : [];
  const videoSampleAspectRatio = sarWidth && sarHeight ? sarWidth / sarHeight : undefined;
  const videoRotation = (
    Array.isArray(videoStream?.side_data_list) ? videoStream.side_data_list : []
  )
    .map((sideData) => asSafeIntegerInRange(readRecord(sideData)?.rotation, {}))
    .find((rotation) => rotation !== undefined);
  const audioCodec = normalizeOptionalLowercaseString(audioStream?.codec_name);
  const videoCodec = normalizeOptionalLowercaseString(videoStream?.codec_name);
  const videoPixelFormat = normalizeOptionalLowercaseString(videoStream?.pix_fmt);
  const videoProfile = normalizeOptionalLowercaseString(videoStream?.profile);
  const audioStreamIndex = asSafeIntegerInRange(audioStream?.index, { min: 0 });
  const videoStreamIndex = asSafeIntegerInRange(videoStream?.index, { min: 0 });
  return {
    ...(durationMs ? { durationMs } : {}),
    ...(kind === "video" && width && height ? { width, height } : {}),
    ...(videoRotation !== undefined ? { videoRotation } : {}),
    ...(videoSampleAspectRatio !== undefined ? { videoSampleAspectRatio } : {}),
    ...(audioCodec ? { audioCodec } : {}),
    ...(audioStreamIndex !== undefined ? { audioStreamIndex } : {}),
    ...(videoCodec ? { videoCodec } : {}),
    ...(videoPixelFormat ? { videoPixelFormat } : {}),
    ...(videoProfile ? { videoProfile } : {}),
    ...(videoStreamIndex !== undefined ? { videoStreamIndex } : {}),
  };
}

function isMissingFdProtocolError(error: unknown): boolean {
  const stderr = readRecord(error)?.stderr;
  const message = typeof stderr === "string" ? stderr : error instanceof Error ? error.message : "";
  // ffprobe < 6.0 (no fd: protocol, e.g. 4.4 and 5.1) rejects `-fd` with
  // "Failed to set value '0' for option 'fd': Option not found".
  return /(?:fd:.*protocol not found|protocol not found.*fd|unrecognized option ['"]?fd|option ['"]?fd\b.*not found)/is.test(
    message,
  );
}

async function probeMediaSource(
  source: { stdinFile: CommandStdinFile } | { input: Buffer },
  kind: MediaProbeKind,
  { timeoutMs, inputFormat }: { timeoutMs?: number; inputFormat?: "matroska" | "mov" } = {},
): Promise<PlaybackMediaProbeResult | null> {
  const isFileDescriptor = "stdinFile" in source;
  const runProbe = async (protocol: "fd" | "pipe") =>
    await runFfprobe(
      [
        "-v",
        "error",
        "-protocol_whitelist",
        protocol,
        "-show_entries",
        "format=duration:stream=index,codec_type,codec_name,profile,pix_fmt,duration,width,height,sample_aspect_ratio:stream_disposition=default,attached_pic:stream_side_data=rotation",
        "-of",
        "json",
        ...(inputFormat ? ["-f", inputFormat] : []),
        ...(protocol === "fd" ? ["-fd", "0"] : []),
        protocol === "fd" ? "fd:" : "pipe:0",
      ],
      { ...source, timeoutMs },
    );
  try {
    const stdout = await runProbe(isFileDescriptor ? "fd" : "pipe");
    return parseFfprobeMediaMetadata(stdout, kind);
  } catch (error) {
    if (isFileDescriptor && isMissingFdProtocolError(error)) {
      try {
        return parseFfprobeMediaMetadata(await runProbe("pipe"), kind);
      } catch {
        return null;
      }
    }
    return null;
  }
}

/** Keep encoded playback facts separate from attachment display dimensions. */
export function toMediaProbeResult(result: PlaybackMediaProbeResult | null): MediaProbeResult {
  if (!result) {
    return {};
  }
  const swapsAxes = Math.abs(result.videoRotation ?? 0) % 180 === 90;
  // Non-square pixels change display width before rotation; playback keeps encoded axes.
  const width =
    result.width &&
    (parsePositiveInteger(Math.round(result.width * (result.videoSampleAspectRatio ?? 1))) ??
      result.width);
  return {
    ...(result.durationMs ? { durationMs: result.durationMs } : {}),
    ...(width && result.height
      ? {
          width: swapsAxes ? result.height : width,
          height: swapsAxes ? width : result.height,
        }
      : {}),
  };
}

/** Probes a bounded batch under one elapsed-time budget, unaffected by wall-clock steps. */
export async function probeMediaFilesWithinBudget(
  inputs: readonly {
    filePath: string;
    kind: MediaProbeKind | "image";
  }[],
  options: {
    budgetMs: number;
    concurrency: number;
    maxProbes: number;
  },
): Promise<MediaProbeResult[]> {
  const results: MediaProbeResult[] = inputs.map(() => ({}));
  const deadlineMs = performance.now() + options.budgetMs;
  const probeCount = Math.min(inputs.length, options.maxProbes);
  for (let offset = 0; offset < probeCount; offset += options.concurrency) {
    const timeoutMs = deadlineMs - performance.now();
    if (timeoutMs <= 0) {
      break;
    }
    const batchEnd = Math.min(offset + options.concurrency, probeCount);
    const batch = inputs.slice(offset, batchEnd);
    const batchResults = await Promise.all(
      batch.map(async ({ filePath, kind }) => {
        try {
          if (kind === "image") {
            await using file = await openLocalFileSafely({ filePath });
            const header = Buffer.allocUnsafe(Math.min(file.stat.size, 256 * 1024));
            const { bytesRead } = await file.handle.read(header, 0, header.length, 0);
            return readImageMetadataFromPrefix(header.subarray(0, bytesRead)) ?? {};
          }
          await using input = await openCommandStdinFile(filePath);
          return toMediaProbeResult(
            await probeMediaSource({ stdinFile: input.stdinFile }, kind, { timeoutMs }),
          );
        } catch {
          return {};
        }
      }),
    );
    for (const [batchIndex, metadata] of batchResults.entries()) {
      results[offset + batchIndex] = metadata;
    }
  }
  return results;
}

/** Probes duration and first-stream codecs from an already validated local descriptor. */
export async function probePlaybackMediaFile(
  stdinFile: CommandStdinFile,
  kind: MediaProbeKind,
): Promise<PlaybackMediaProbeResult | null> {
  return await probeMediaSource({ stdinFile }, kind);
}

export async function probeAudioContainerMime(
  filePath: string,
  containerMime: "video/webm" | "video/mp4",
): Promise<"audio/webm" | "audio/mp4" | undefined> {
  await using opened = await openLocalFileSafely({ filePath }).catch(() => null);
  if (!opened) {
    return undefined;
  }
  const streams = await probeMediaSource({ stdinFile: bindCommandStdinFile(opened) }, "audio", {
    inputFormat: containerMime === "video/webm" ? "matroska" : "mov",
  });
  return streams?.audioStreamIndex !== undefined && streams.videoStreamIndex === undefined
    ? containerMime === "video/webm"
      ? "audio/webm"
      : "audio/mp4"
    : undefined;
}

type VideoDimensions = {
  width: number;
  height: number;
};

/** Probes a video buffer while preserving the existing public media-runtime API. */
export async function probeVideoDimensions(buffer: Buffer): Promise<VideoDimensions | undefined> {
  const { width, height } = toMediaProbeResult(await probeMediaSource({ input: buffer }, "video"));
  return width && height ? { width, height } : undefined;
}
