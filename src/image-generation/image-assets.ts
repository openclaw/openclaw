import { canonicalizeBase64 } from "@openclaw/media-core/base64";
import { MAX_IMAGE_BYTES } from "@openclaw/media-core/constants";
import { sniffInlineImageMime } from "@openclaw/media-core/inline-image-data-url";
import { extensionForMime } from "@openclaw/media-core/mime";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import type { GeneratedImageAsset, ImageGenerationSourceImage } from "./asset-types.js";

const DEFAULT_IMAGE_MIME_TYPE = "image/png";
const DEFAULT_IMAGE_FILE_PREFIX = "image";
const INLINE_IMAGE_JSON_RESPONSE_ENVELOPE_BYTES = 1024 * 1024;
const CONSERVATIVE_SNIFFED_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);

export type ImageMimeTypeDetection = {
  mimeType: string;
  extension: string;
};

export type OpenAiCompatibleImageResponseEntry = {
  b64_json?: unknown;
  mime_type?: unknown;
  revised_prompt?: unknown;
};

export type OpenAiCompatibleImageResponsePayload = {
  data?: unknown;
};

export function resolveInlineImageJsonResponseMaxBytes(
  maxImages: number,
  maxImageBytes: number,
): number {
  const imageCount = Number.isFinite(maxImages) ? Math.max(1, Math.trunc(maxImages)) : 1;
  const imageBytes =
    Number.isFinite(maxImageBytes) && maxImageBytes > 0
      ? Math.max(1, Math.trunc(maxImageBytes))
      : MAX_IMAGE_BYTES;
  const maxBase64Bytes = Math.ceil((imageBytes * imageCount * 4) / 3);
  return maxBase64Bytes + INLINE_IMAGE_JSON_RESPONSE_ENVELOPE_BYTES;
}

function throwMalformedImageResponse(message: string | undefined): never | undefined {
  if (message) {
    throw new Error(message);
  }
  return undefined;
}

export function imageFileExtensionForMimeType(
  mimeType: string | undefined,
  fallback = "png",
): string {
  const normalized = normalizeOptionalLowercaseString(mimeType)?.split(";")[0]?.trim();
  if (!normalized) {
    return fallback;
  }
  const known = extensionForMime(normalized)?.replace(/^\./u, "");
  if (known) {
    return known;
  }
  if (normalized.includes("jpeg") || normalized.includes("jpg")) {
    return "jpg";
  }
  if (normalized.includes("svg")) {
    return "svg";
  }
  const slashIndex = normalized.indexOf("/");
  return slashIndex >= 0 ? normalized.slice(slashIndex + 1) || fallback : fallback;
}

export function sniffImageMimeType(
  buffer: Buffer,
  fallbackMimeType = DEFAULT_IMAGE_MIME_TYPE,
): ImageMimeTypeDetection {
  const sniffed = sniffInlineImageMime(buffer);
  const mimeType =
    sniffed && CONSERVATIVE_SNIFFED_IMAGE_MIMES.has(sniffed)
      ? sniffed
      : buffer.length >= 8 && buffer.readUInt32BE(0) === 0x89504e47
        ? "image/png"
        : fallbackMimeType;
  return {
    mimeType,
    extension: imageFileExtensionForMimeType(mimeType),
  };
}

export function toImageDataUrl(params: {
  buffer: Buffer;
  mimeType?: string;
  defaultMimeType?: string;
}): string {
  const mimeType =
    normalizeOptionalString(params.mimeType) ??
    normalizeOptionalString(params.defaultMimeType) ??
    DEFAULT_IMAGE_MIME_TYPE;
  return `data:${mimeType};base64,${params.buffer.toString("base64")}`;
}

export function resolveImageSourceUrl(
  image: { url?: string; buffer?: Buffer; mimeType?: string } | undefined,
  missingDataMessage: string,
): string | undefined {
  if (!image) {
    return undefined;
  }
  const url = normalizeOptionalString(image.url);
  if (url) {
    return url;
  }
  if (!image.buffer) {
    throw new Error(missingDataMessage);
  }
  return toImageDataUrl({ buffer: image.buffer, mimeType: image.mimeType });
}

function readImageDataUrlParts(dataUrl: string) {
  const match = dataUrl.match(/^data:(image\/[^;,]+)(?:;[^,]*)?;base64,(.+)$/is);
  if (!match) {
    return undefined;
  }
  const mimeType = normalizeOptionalString(match[1]);
  const base64 = normalizeOptionalString(match[2]);
  if (!mimeType || !base64) {
    return undefined;
  }
  return { mimeType, base64 };
}

export function parseImageDataUrl(
  dataUrl: string,
): { mimeType: string; base64: string } | undefined {
  const parsed = readImageDataUrlParts(dataUrl);
  if (!parsed) {
    return undefined;
  }
  const canonicalBase64 = canonicalizeBase64(parsed.base64);
  if (!canonicalBase64) {
    return undefined;
  }
  return { mimeType: parsed.mimeType, base64: canonicalBase64 };
}

export function generatedImageAssetFromBase64(params: {
  base64: string | undefined;
  index: number;
  mimeType?: string;
  revisedPrompt?: string;
  defaultMimeType?: string;
  fileNamePrefix?: string;
  sniffMimeType?: boolean;
}): GeneratedImageAsset | undefined {
  const base64 = normalizeOptionalString(params.base64);
  const canonicalBase64 = base64 ? canonicalizeBase64(base64) : undefined;
  if (!canonicalBase64) {
    return undefined;
  }
  const buffer = Buffer.from(canonicalBase64, "base64");
  const explicitMimeType = normalizeOptionalString(params.mimeType);
  const defaultMimeType =
    normalizeOptionalString(params.defaultMimeType) ?? DEFAULT_IMAGE_MIME_TYPE;
  const detected =
    params.sniffMimeType && !explicitMimeType
      ? sniffImageMimeType(buffer, defaultMimeType)
      : undefined;
  const mimeType = explicitMimeType ?? detected?.mimeType ?? defaultMimeType;
  const prefix = normalizeOptionalString(params.fileNamePrefix) ?? DEFAULT_IMAGE_FILE_PREFIX;
  const image: GeneratedImageAsset = {
    buffer,
    mimeType,
    fileName: `${prefix}-${params.index + 1}.${detected?.extension ?? imageFileExtensionForMimeType(mimeType)}`,
  };
  const revisedPrompt = normalizeOptionalString(params.revisedPrompt);
  if (revisedPrompt) {
    image.revisedPrompt = revisedPrompt;
  }
  return image;
}

export function generatedImageAssetFromDataUrl(params: {
  dataUrl: string;
  index: number;
  fileNamePrefix?: string;
}): GeneratedImageAsset | undefined {
  const parsed = parseImageDataUrl(params.dataUrl);
  if (!parsed) {
    return undefined;
  }
  return generatedImageAssetFromBase64({
    base64: parsed.base64,
    index: params.index,
    mimeType: parsed.mimeType,
    fileNamePrefix: params.fileNamePrefix,
  });
}

export function generatedImageAssetFromOpenAiCompatibleEntry(
  entry: OpenAiCompatibleImageResponseEntry,
  index: number,
  options: {
    defaultMimeType?: string;
    fileNamePrefix?: string;
    sniffMimeType?: boolean;
  } = {},
): GeneratedImageAsset | undefined {
  return generatedImageAssetFromBase64({
    base64: normalizeOptionalString(entry.b64_json),
    index,
    mimeType: normalizeOptionalString(entry.mime_type),
    revisedPrompt: normalizeOptionalString(entry.revised_prompt),
    defaultMimeType: options.defaultMimeType,
    fileNamePrefix: options.fileNamePrefix,
    sniffMimeType: options.sniffMimeType,
  });
}

export function parseOpenAiCompatibleImageResponse(
  payload: unknown,
  options: {
    defaultMimeType?: string;
    fileNamePrefix?: string;
    malformedResponseError?: string;
    sniffMimeType?: boolean;
  } = {},
): GeneratedImageAsset[] {
  if (!isRecord(payload)) {
    throwMalformedImageResponse(options.malformedResponseError);
    return [];
  }
  const data = payload.data ?? [];
  if (!Array.isArray(data)) {
    throwMalformedImageResponse(options.malformedResponseError);
    return [];
  }

  const images: GeneratedImageAsset[] = [];
  for (const [index, entry] of data.entries()) {
    const image = isRecord(entry)
      ? generatedImageAssetFromOpenAiCompatibleEntry(entry, index, options)
      : undefined;
    if (!image) {
      throwMalformedImageResponse(options.malformedResponseError);
      continue;
    }
    images.push(image);
  }
  return images;
}

export function imageSourceUploadFileName(params: {
  image: ImageGenerationSourceImage;
  index: number;
  defaultMimeType?: string;
  fileNamePrefix?: string;
}): string {
  const fileName = normalizeOptionalString(params.image.fileName);
  if (fileName) {
    return fileName;
  }
  const mimeType =
    normalizeOptionalString(params.image.mimeType) ??
    normalizeOptionalString(params.defaultMimeType) ??
    DEFAULT_IMAGE_MIME_TYPE;
  const prefix = normalizeOptionalString(params.fileNamePrefix) ?? DEFAULT_IMAGE_FILE_PREFIX;
  return `${prefix}-${params.index + 1}.${imageFileExtensionForMimeType(mimeType)}`;
}
