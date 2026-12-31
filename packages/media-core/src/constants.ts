export const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
export const MAX_AUDIO_BYTES = 16 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 16 * 1024 * 1024;
export const MAX_DOCUMENT_BYTES = 100 * 1024 * 1024;

export type MediaKind = "image" | "audio" | "video" | "document" | "sticker" | "unknown";

export function isNativeAudioMime(mime: string | undefined): mime is "audio/wav" | "audio/mpeg" {
  return mime === "audio/wav" || mime === "audio/mpeg";
}

const SUPPORTED_MODEL_DOCUMENT_MIMES = new Set([
  "model/gltf-binary",
  "model/stl",
  "model/obj",
  "model/step",
]);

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
  if (mime.startsWith("model/")) {
    const normalized = mime.split(";", 1)[0]?.trim().toLowerCase();
    return normalized && SUPPORTED_MODEL_DOCUMENT_MIMES.has(normalized) ? "document" : undefined;
  }
  return undefined;
}

const MAX_BYTES_BY_KIND = new Map<MediaKind, number>([
  ["image", MAX_IMAGE_BYTES],
  ["audio", MAX_AUDIO_BYTES],
  ["video", MAX_VIDEO_BYTES],
]);

export function maxBytesForKind(kind: MediaKind): number {
  return MAX_BYTES_BY_KIND.get(kind) ?? MAX_DOCUMENT_BYTES;
}
