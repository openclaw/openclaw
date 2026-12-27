import { isUtf8 } from "node:buffer";
import path from "node:path";
import { type MediaKind, mediaKindFromMime } from "./constants.js";
import { extnameFromAnyPath } from "./file-name.js";

export const FILE_TYPE_SNIFF_MAX_BYTES = 1024 * 1024;

const NATIVE_AUDIO_EXT_BY_MIME = {
  "audio/mpeg": ".mp3",
  "audio/mp3": ".mp3",
  "audio/wav": ".wav",
  "audio/wave": ".wav",
  "audio/x-wav": ".wav",
};

const EXT_BY_MIME: Record<string, string> = {
  "image/avif": ".avif",
  "image/heic": ".heic",
  "image/heic-sequence": ".heic",
  "image/heif": ".heif",
  "image/heif-sequence": ".heif",
  "image/bmp": ".bmp",
  "image/jpg": ".jpg",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/svg+xml": ".svg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "audio/aiff": ".aiff",
  "audio/x-aiff": ".aiff",
  "audio/ogg": ".ogg",
  ...NATIVE_AUDIO_EXT_BY_MIME,
  "audio/flac": ".flac",
  "audio/aac": ".aac",
  "audio/amr": ".amr",
  "audio/opus": ".opus",
  "audio/webm": ".webm",
  "audio/x-m4a": ".m4a",
  "audio/m4a": ".m4a",
  "audio/mp4": ".m4a",
  "audio/x-caf": ".caf",
  "video/x-msvideo": ".avi",
  "video/x-m4v": ".m4v",
  "video/mp4": ".mp4",
  "video/x-matroska": ".mkv",
  "video/webm": ".webm",
  "video/x-flv": ".flv",
  "video/x-ms-wmv": ".wmv",
  "video/quicktime": ".mov",
  "application/pdf": ".pdf",
  "application/json": ".json",
  "application/yaml": ".yaml",
  "application/zip": ".zip",
  "application/hwp+zip": ".hwpx",
  "application/gzip": ".gz",
  "application/x-tar": ".tar",
  "application/x-7z-compressed": ".7z",
  "application/vnd.rar": ".rar",
  "application/java-archive": ".jar",
  "application/vnd.android.package-archive": ".apk",
  "application/x-xpinstall": ".xpi",
  "application/msword": ".doc",
  "application/vnd.ms-excel": ".xls",
  "application/vnd.ms-powerpoint": ".ppt",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "text/csv": ".csv",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/x-diff": ".diff",
  "text/html": ".html",
  "text/xml": ".xml",
  "text/css": ".css",
  "application/xml": ".xml",
};

function buildMimeByExtension(overrides: Record<string, string>): Record<string, string> {
  const byExtension: Record<string, string> = {};
  for (const [mime, ext] of Object.entries(EXT_BY_MIME)) {
    byExtension[ext] ??= mime;
  }
  return Object.assign(byExtension, overrides);
}

const MIME_BY_EXT = /* @__PURE__ */ buildMimeByExtension({
  ".jpg": "image/jpeg",
  ".m2a": "audio/mpeg",
  ".m4b": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".oga": "audio/ogg",
  ".wav": "audio/wav",
  ".webm": "video/webm",
  ".aif": "audio/aiff",
  ".aifc": "audio/aiff",
  ".jpeg": "image/jpeg",
  ".cfg": "text/plain",
  ".conf": "text/plain",
  ".env": "text/plain",
  ".ini": "text/plain",
  ".js": "text/javascript",
  ".log": "text/plain",
  ".patch": "text/x-diff",
  ".htm": "text/html",
  ".tsv": "text/tab-separated-values",
  ".xml": "text/xml",
  ".yml": "application/yaml",
});

// A .diff or .patch name is not proof of text: byte detection keeps these types only for UTF-8 text.
const TEXT_BYTES_REQUIRED_MIMES = new Set(["text/x-diff"]);
const TEXT_CONTROL_BYTES = new Set([0x09, 0x0a, 0x0c, 0x0d, 0x1b]);

function isUtf8TextSample(buffer: Buffer): boolean {
  let sample = buffer.subarray(0, 8192);
  if (buffer.length > sample.length) {
    // Drop a UTF-8 sequence cut at the sample end.
    for (let i = sample.length - 1; i >= sample.length - 4; i--) {
      const byte = sample[i] ?? 0;
      if ((byte & 0xc0) !== 0x80) {
        const width = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
        sample = i + width > sample.length ? sample.subarray(0, i) : sample;
        break;
      }
    }
  }
  return (
    isUtf8(sample) &&
    !sample.some((byte) => byte === 0x7f || (byte < 0x20 && !TEXT_CONTROL_BYTES.has(byte)))
  );
}

const AMBIGUOUS_VIDEO_MIME_BY_AUDIO_MIME: Readonly<Record<string, string>> = {
  "audio/mp4": "video/mp4",
  "audio/x-m4a": "video/mp4",
  "audio/m4a": "video/mp4",
  "audio/webm": "video/webm",
};

const IMAGE_FORMATS = new Set(["avif", "jpg", "jpeg", "heic", "heif", "png", "webp", "gif"]);

const ZIP_CONTAINER_MIMES = new Set([
  "application/java-archive",
  "application/vnd.android.package-archive",
  "application/vnd.apple.keynote",
  "application/vnd.apple.numbers",
  "application/vnd.apple.pages",
  "application/vnd.google-earth.kmz",
  "application/vnd.ms-excel.sheet.macroenabled.12",
  "application/vnd.ms-excel.template.macroenabled.12",
  "application/vnd.ms-powerpoint.presentation.macroenabled.12",
  "application/vnd.ms-powerpoint.slideshow.macroenabled.12",
  "application/vnd.ms-powerpoint.template.macroenabled.12",
  "application/vnd.ms-visio.drawing",
  "application/vnd.ms-visio.drawing.macroenabled.12",
  "application/vnd.ms-visio.stencil",
  "application/vnd.ms-visio.stencil.macroenabled.12",
  "application/vnd.ms-visio.template",
  "application/vnd.ms-visio.template.macroenabled.12",
  "application/vnd.ms-word.document.macroenabled.12",
  "application/vnd.ms-word.template.macroenabled.12",
  "application/vnd.oasis.opendocument.graphics",
  "application/vnd.oasis.opendocument.graphics-template",
  "application/vnd.oasis.opendocument.presentation",
  "application/vnd.oasis.opendocument.presentation-template",
  "application/vnd.oasis.opendocument.spreadsheet",
  "application/vnd.oasis.opendocument.spreadsheet-template",
  "application/vnd.oasis.opendocument.text",
  "application/vnd.oasis.opendocument.text-template",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.presentationml.slideshow",
  "application/vnd.openxmlformats-officedocument.presentationml.template",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.template",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.template",
  "application/x-xpinstall",
  "model/3mf",
]);

export function isZipContainerMime(mime: string): boolean {
  return mime.endsWith("+zip") || ZIP_CONTAINER_MIMES.has(mime);
}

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

async function sniffMime(buffer?: Buffer): Promise<string | undefined> {
  if (!buffer) {
    return undefined;
  }
  try {
    const { fileTypeFromBuffer } = await import("file-type");
    const type = await fileTypeFromBuffer(
      buffer.byteLength <= FILE_TYPE_SNIFF_MAX_BYTES
        ? buffer
        : buffer.subarray(0, FILE_TYPE_SNIFF_MAX_BYTES),
    );
    if (type?.mime) {
      return normalizeMimeType(type.mime);
    }
  } catch {}
  return buffer.toString("ascii", 0, 4) === "caff" ? "audio/x-caf" : undefined;
}

export function getFileExtension(filePath?: string | null): string | undefined {
  if (!filePath) {
    return undefined;
  }
  const url = /^https?:\/\//i.test(filePath) ? URL.parse(filePath) : null;
  if (url) {
    let filename = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
    try {
      const decodable = filename.replace(/%2f/gi, "%252F").replace(/%5c/gi, "%255C");
      filename = decodeURIComponent(decodable);
    } catch {}
    return path.posix.extname(filename).toLowerCase() || undefined;
  }
  const ext = extnameFromAnyPath(filePath).toLowerCase();
  return ext || undefined;
}

export function mimeTypeFromFilePath(filePath?: string | null): string | undefined {
  const ext = getFileExtension(filePath);
  if (!ext) {
    return undefined;
  }
  return MIME_BY_EXT[ext];
}

/** Name-only fallback after byte detection found no type; .diff and .patch need text bytes. */
export function fallbackMimeTypeFromFilePath(filePath?: string | null): string | undefined {
  const mime = mimeTypeFromFilePath(filePath);
  return mime && TEXT_BYTES_REQUIRED_MIMES.has(mime) ? undefined : mime;
}

export function isAudioFileName(fileName?: string | null): boolean {
  return mediaKindFromMime(mimeTypeFromFilePath(fileName)) === "audio";
}

type DetectMimeOptions = {
  buffer?: Buffer;
  headerMime?: string | null;
  additionalMimeHints?: readonly (string | null | undefined)[];
  filePath?: string;
};

export async function detectMime(opts: DetectMimeOptions): Promise<string | undefined> {
  return (await detectMimeWithSniff(opts)).mime;
}

export async function detectMimeWithSniff(
  opts: DetectMimeOptions,
): Promise<{ mime?: string; sniffed?: string }> {
  const nameMime = MIME_BY_EXT[getFileExtension(opts.filePath) ?? ""];
  const extMime =
    nameMime && TEXT_BYTES_REQUIRED_MIMES.has(nameMime) && opts.buffer
      ? isUtf8TextSample(opts.buffer)
        ? nameMime
        : undefined
      : nameMime;
  const mimeHints = [opts.headerMime, ...(opts.additionalMimeHints ?? [])]
    .map((mime) => normalizeMimeType(mime))
    .filter((mime): mime is string => Boolean(mime));
  const headerMime = mimeHints[0];
  const sniffed = await sniffMime(opts.buffer);
  const sniffedGenericContainer =
    sniffed === "application/octet-stream" || sniffed === "application/zip";

  const specificExtMime =
    extMime && extMime !== sniffed && !extMime.startsWith("image/") ? extMime : undefined;
  const genericContainerMime =
    sniffed === "application/zip"
      ? [extMime, ...mimeHints].find((mime) => mime && isZipContainerMime(mime))
      : sniffed === "application/octet-stream"
        ? (specificExtMime ?? mimeHints.find((mime) => mime !== "application/octet-stream"))
        : undefined;
  const inferred = sniffedGenericContainer
    ? (genericContainerMime ?? sniffed)
    : (sniffed ?? extMime);
  const audioContainerHint =
    inferred &&
    [...mimeHints, extMime].find(
      (mime) => mime && AMBIGUOUS_VIDEO_MIME_BY_AUDIO_MIME[mime] === inferred,
    );
  return { mime: audioContainerHint || inferred || headerMime, sniffed };
}

export function isNativeAudioFileHint(mime: string, fileName?: string): boolean {
  const type = normalizeMimeType(mime);
  return (
    (type !== undefined && Object.hasOwn(NATIVE_AUDIO_EXT_BY_MIME, type)) ||
    /\.(?:wav|mp3)$/i.test(fileName ?? "")
  );
}

export function extensionForMime(mime?: string | null): string | undefined {
  const normalized = normalizeMimeType(mime);
  if (!normalized) {
    return undefined;
  }
  return Object.hasOwn(EXT_BY_MIME, normalized) ? EXT_BY_MIME[normalized] : undefined;
}

export function isGifMedia(opts: {
  contentType?: string | null;
  fileName?: string | null;
}): boolean {
  if (normalizeMimeType(opts.contentType) === "image/gif") {
    return true;
  }
  const ext = getFileExtension(opts.fileName);
  return ext === ".gif";
}

export function imageMimeFromFormat(format?: string | null): string | undefined {
  if (!format) {
    return undefined;
  }
  const normalized = format.toLowerCase();
  return IMAGE_FORMATS.has(normalized) ? MIME_BY_EXT[`.${normalized}`] : undefined;
}

export function kindFromMime(mime?: string | null): MediaKind | undefined {
  return mediaKindFromMime(normalizeMimeType(mime));
}
