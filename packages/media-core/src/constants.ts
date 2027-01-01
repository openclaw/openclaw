import { normalizeMimeType } from "./mime-hints.js";

export {
  HEADERLESS_CSV_MIME_TYPE,
  isHeaderlessCsvMime,
  isNativeAudioFileHint,
  normalizeMimeType,
} from "./mime-hints.js";

export const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
export const MAX_AUDIO_BYTES = 16 * 1024 * 1024;
export const MAX_CONVERTED_AUDIO_BYTES = 12 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 16 * 1024 * 1024;
export const MAX_DOCUMENT_BYTES = 100 * 1024 * 1024;

export type MediaKind = "image" | "audio" | "video" | "document" | "sticker" | "unknown";

export function isNativeAudioMime(mime: string | undefined): mime is "audio/wav" | "audio/mpeg" {
  return mime === "audio/wav" || mime === "audio/mpeg";
}

export function mediaKindFromMime(mime?: string | null): MediaKind | undefined {
  if (!mime) {
    return undefined;
  }
  if (mime.startsWith("image/")) {
    return "image";
  }
  if (mime.startsWith("audio/")) {
    return "audio";
  }
  if (mime.startsWith("video/")) {
    return "video";
  }
  if (mime.startsWith("text/")) {
    return "document";
  }
  if (mime.startsWith("application/")) {
    return "document";
  }
  return undefined;
}

export function kindFromMime(mime?: string | null): MediaKind | undefined {
  return mediaKindFromMime(normalizeMimeType(mime));
}

const MAX_BYTES_BY_KIND = new Map<MediaKind, number>([
  ["image", MAX_IMAGE_BYTES],
  ["audio", MAX_AUDIO_BYTES],
  ["video", MAX_VIDEO_BYTES],
]);

export function maxBytesForKind(kind: MediaKind): number {
  return MAX_BYTES_BY_KIND.get(kind) ?? MAX_DOCUMENT_BYTES;
}
