import type { EmbeddingMediaModality } from "openclaw/plugin-sdk/embedding-providers";

export const audioFormats = new Map([
  ["audio/wav", "wav"],
  ["audio/x-wav", "wav"],
  ["audio/mpeg", "mp3"],
  ["audio/mp3", "mp3"],
  ["audio/flac", "flac"],
]);
const imageFormats = ["image/jpeg", "image/png", "image/gif"];

export function embeddingMediaMimeTypes(modalities: readonly EmbeddingMediaModality[]) {
  return [
    ...(modalities.includes("image") ? imageFormats : []),
    ...(modalities.includes("audio") ? audioFormats.keys() : []),
  ];
}
