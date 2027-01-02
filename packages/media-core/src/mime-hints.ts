export const NATIVE_AUDIO_EXT_BY_MIME = {
  "audio/mpeg": ".mp3",
  "audio/mp3": ".mp3",
  "audio/wav": ".wav",
  "audio/wave": ".wav",
  "audio/x-wav": ".wav",
};

const MIME_SYNONYMS: Record<string, string> = {
  "image/apng": "image/png",
  "text/yaml": "application/yaml",
  "application/x-yaml": "application/yaml",
  "application/xml": "text/xml",
  "video/vnd.avi": "video/x-msvideo",
  "video/matroska": "video/x-matroska",
};

export function normalizeMimeType(mime?: string | null): string | undefined {
  if (!mime) {
    return undefined;
  }
  const cleaned = mime.split(";")[0]?.trim().toLowerCase();
  if (!cleaned) {
    return undefined;
  }
  return Object.hasOwn(MIME_SYNONYMS, cleaned) ? MIME_SYNONYMS[cleaned] : cleaned;
}

export const HEADERLESS_CSV_MIME_TYPE = "text/csv; header=absent";

export function isHeaderlessCsvMime(mime: string): boolean {
  return /^\s*text\/csv\s*(?:;(?!\s*header\s*=)(?:[^";]|"(?:[^"\\]|\\.)*")*)*;\s*header\s*=\s*(?:absent|"\\?a\\?b\\?s\\?e\\?n\\?t")\s*(?:;|$)/i.test(
    mime,
  );
}

export function isNativeAudioFileHint(mime: string, fileName?: string): boolean {
  const type = normalizeMimeType(mime);
  return (
    (type !== undefined && Object.hasOwn(NATIVE_AUDIO_EXT_BY_MIME, type)) ||
    /\.(?:wav|mp3)$/i.test(fileName ?? "")
  );
}
