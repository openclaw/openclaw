import type { IFormat, TrackType } from "music-metadata";

/**
 * Playback length of an audio or video buffer in milliseconds, read in-process with
 * music-metadata (no ffprobe). Returns undefined when the parser can't report one.
 */
export async function readMediaDurationMs(
  buffer: Uint8Array,
  file: { contentType?: string; fileName?: string } = {},
): Promise<number | undefined> {
  try {
    const { parseBuffer, TrackType } = await import("music-metadata");
    const metadata = await parseBuffer(
      buffer,
      file.contentType || file.fileName
        ? { mimeType: file.contentType, size: buffer.byteLength, path: file.fileName }
        : undefined,
      { duration: true, skipCovers: true },
    );
    const seconds = resolvePresentationDuration(metadata.format, TrackType.audio);
    return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0
      ? Math.round(seconds * 1000)
      : undefined;
  } catch {
    return undefined;
  }
}

// Edited single-track AAC reports the audio track's raw length in `duration`; the movie
// timeline in `containerDuration` is what plays (#205285). Other files keep `duration`.
function resolvePresentationDuration(format: IFormat, audio: TrackType): number | undefined {
  const [track] = format.trackInfo;
  if (
    format.trackInfo.length === 1 &&
    track?.type === audio &&
    track.codecId === "mp4a" &&
    track.codecName === "MPEG-4/AAC" &&
    format.containerDuration !== undefined &&
    Number.isFinite(format.containerDuration) &&
    format.containerDuration > 0
  ) {
    return format.containerDuration;
  }
  return format.duration;
}
