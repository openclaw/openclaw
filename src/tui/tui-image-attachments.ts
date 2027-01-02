import { randomUUID } from "node:crypto";
import { constants as fsConstants, statSync } from "node:fs";
import { open } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_IMAGE_BYTES } from "@openclaw/media-core/constants";
import { hasErrnoCode } from "../infra/errno.js";
import { readImageMetadataFromHeader } from "../media/image-header-metadata.js";
import { MAX_IMAGE_INPUT_PIXELS } from "../media/image-processor-config.js";
import type { TuiChatAttachment } from "./tui-backend.js";
import type { TuiImageSource } from "./tui-images.js";

export const TUI_MAX_PENDING_IMAGES = 10;
export const TUI_IMAGE_ATTACH_MAX_BYTES = MAX_IMAGE_BYTES;

const SUPPORTED_TUI_IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

export type SupportedTuiImageMimeType = (typeof SUPPORTED_TUI_IMAGE_MIME_TYPES)[number];

const IMAGE_EXTENSIONS: Readonly<Record<string, SupportedTuiImageMimeType>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const EXTENSION_BY_MIME: Readonly<Record<SupportedTuiImageMimeType, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

export type TuiPendingImageAttachment = {
  id: string;
  type: "image";
  mimeType: SupportedTuiImageMimeType;
  fileName: string;
  content: string;
  origin: "paste" | "file";
  sizeBytes: number;
  width: number;
  height: number;
};

export type TuiImageAttachResult =
  | { ok: true; attachment: TuiPendingImageAttachment }
  | { ok: false; error: string };

export function normalizeTuiImageMimeType(raw: string): SupportedTuiImageMimeType | undefined {
  const base = raw.split(";", 1)[0]?.trim().toLowerCase();
  if (!base) {
    return undefined;
  }
  if (base === "image/jpg") {
    return "image/jpeg";
  }
  return SUPPORTED_TUI_IMAGE_MIME_TYPES.find((mime) => mime === base);
}

export function selectPreferredImageMimeType(mimeList: readonly string[]): string | undefined {
  for (const preferred of SUPPORTED_TUI_IMAGE_MIME_TYPES) {
    const match = mimeList.find((entry) => normalizeTuiImageMimeType(entry) === preferred);
    if (match) {
      return match;
    }
  }
  return undefined;
}

export function detectImageMimeFromMagicBytes(
  bytes: Uint8Array,
): SupportedTuiImageMimeType | undefined {
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.byteLength >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return undefined;
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function createPendingImageAttachmentFromBytes(params: {
  bytes: Buffer;
  mimeType?: string;
  fileName?: string;
  origin: "paste" | "file";
  maxBytes?: number;
  index?: number;
}): TuiImageAttachResult {
  const maxBytes = params.maxBytes ?? TUI_IMAGE_ATTACH_MAX_BYTES;
  if (params.bytes.byteLength === 0) {
    return { ok: false, error: "image is empty" };
  }
  if (params.bytes.byteLength > maxBytes) {
    return {
      ok: false,
      error: `image exceeds ${formatByteSize(maxBytes)} limit (${formatByteSize(params.bytes.byteLength)})`,
    };
  }
  const detectedMime = detectImageMimeFromMagicBytes(params.bytes);
  const declaredMime = params.mimeType ? normalizeTuiImageMimeType(params.mimeType) : undefined;
  const mimeType = detectedMime ?? declaredMime;
  if (!mimeType || !detectedMime) {
    return { ok: false, error: "unsupported image format (use PNG, JPEG, WebP, or GIF)" };
  }
  const metadata = readImageMetadataFromHeader(params.bytes);
  if (!metadata || metadata.width <= 0 || metadata.height <= 0) {
    return { ok: false, error: "could not read image dimensions" };
  }
  if (metadata.width * metadata.height > MAX_IMAGE_INPUT_PIXELS) {
    return {
      ok: false,
      error: `image dimensions exceed pixel limit (${metadata.width}x${metadata.height})`,
    };
  }
  const ext = EXTENSION_BY_MIME[mimeType];
  const fallbackName = `pasted-image-${params.index ?? 1}.${ext}`;
  const trimmedName = params.fileName?.trim();
  const fileName = trimmedName ? path.basename(trimmedName) : fallbackName;
  return {
    ok: true,
    attachment: {
      id: randomUUID(),
      type: "image",
      mimeType,
      fileName,
      content: params.bytes.toString("base64"),
      origin: params.origin,
      sizeBytes: params.bytes.byteLength,
      width: metadata.width,
      height: metadata.height,
    },
  };
}

function parseShellLikePaths(
  input: string,
  platform: NodeJS.Platform,
  toPath: (token: string) => string | null,
): string[] | null {
  const paths: string[] = [];
  const tokenSeparator = platform === "win32" ? /\s/u : /[ \t\r\n]/u;
  let current = "";
  let quote: "'" | '"' | null = null;
  let hasToken = false;

  for (let index = 0; index < input.length; index += 1) {
    const ch = input[index] ?? "";
    if (quote) {
      if (ch === quote) {
        quote = null;
        continue;
      }
      if (quote === '"' && ch === "\\" && platform !== "win32" && index + 1 < input.length) {
        const next = input[index + 1] ?? "";
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          index += 1;
          continue;
        }
      }
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && platform !== "win32" && index + 1 < input.length) {
      current += input[index + 1] ?? "";
      index += 1;
      hasToken = true;
      continue;
    }
    if (tokenSeparator.test(ch)) {
      if (hasToken) {
        const resolved = toPath(current);
        if (resolved === null) {
          return null;
        }
        paths.push(resolved);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (quote) {
    return null;
  }
  if (hasToken) {
    const resolved = toPath(current);
    if (resolved === null) {
      return null;
    }
    paths.push(resolved);
  }
  return paths;
}

function normalizeCandidateImagePath(
  rawToken: string,
  options: { homeDir: string; platform: NodeJS.Platform },
): string | null {
  const trimmed = rawToken.trim();
  if (!trimmed) {
    return null;
  }
  if (/^(?:https?|data|mailto):/iu.test(trimmed)) {
    return null;
  }
  let resolved = trimmed;
  if (/^file:\/\//iu.test(resolved)) {
    try {
      resolved = fileURLToPath(resolved);
    } catch {
      return null;
    }
  } else if (
    resolved.startsWith("~/") ||
    (options.platform === "win32" && resolved.startsWith("~\\"))
  ) {
    resolved = path.join(options.homeDir, resolved.slice(2));
  }

  const looksLikeLocalPath =
    resolved.startsWith("/") ||
    resolved.startsWith("./") ||
    resolved.startsWith("../") ||
    /^[a-zA-Z]:[\\/]/u.test(resolved) ||
    resolved.startsWith("\\\\");
  if (!looksLikeLocalPath) {
    return null;
  }
  const ext = path.extname(resolved).toLowerCase();
  if (!IMAGE_EXTENSIONS[ext]) {
    return null;
  }
  return resolved;
}

export function parsePastedImageFilePaths(
  pastedText: string,
  options?: { homeDir?: string; platform?: NodeJS.Platform },
): string[] | null {
  const trimmed = pastedText.trim();
  if (!trimmed) {
    return null;
  }
  const platform = options?.platform ?? process.platform;
  const homeDir = options?.homeDir ?? os.homedir();

  const toPath = (candidate: string) =>
    normalizeCandidateImagePath(candidate, { homeDir, platform });

  const shellPaths = parseShellLikePaths(trimmed, platform, toPath);
  if (shellPaths && shellPaths.length > 0) {
    return shellPaths;
  }

  const linePaths: string[] = [];
  for (const rawLine of trimmed.split("\n")) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const unquoted =
      (line.startsWith("'") && line.endsWith("'")) || (line.startsWith('"') && line.endsWith('"'))
        ? line.slice(1, -1)
        : line;
    const resolved = toPath(unquoted);
    if (resolved === null) {
      return null;
    }
    linePaths.push(resolved);
  }
  return linePaths;
}

export function resolveExistingPastedImagePaths(
  pastedText: string,
  options?: {
    homeDir?: string;
    platform?: NodeJS.Platform;
    isRegularFile?: (filePath: string) => boolean;
  },
): string[] | null {
  const candidates = parsePastedImageFilePaths(pastedText, options);
  if (!candidates || candidates.length === 0) {
    return null;
  }
  const isRegularFile =
    options?.isRegularFile ??
    ((filePath: string) => {
      try {
        return statSync(filePath).isFile();
      } catch {
        return false;
      }
    });
  return candidates.every((candidate) => isRegularFile(candidate)) ? candidates : null;
}

export type BoundedFileReadResult =
  | { ok: true; bytes: Buffer }
  | {
      ok: false;
      reason: "not-found" | "not-regular-file" | "too-large" | "read-error";
      sizeBytes?: number;
      error?: string;
    };

export async function readBoundedRegularFile(
  filePath: string,
  maxBytes: number,
): Promise<BoundedFileReadResult> {
  const flags = fsConstants.O_RDONLY | (process.platform !== "win32" ? fsConstants.O_NONBLOCK : 0);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, flags);
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return { ok: false, reason: "not-found" };
    }
    return {
      ok: false,
      reason: "read-error",
      error: error instanceof Error ? error.message : String(error),
    };
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      return { ok: false, reason: "not-regular-file" };
    }
    if (info.size > maxBytes) {
      return { ok: false, reason: "too-large", sizeBytes: info.size };
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const limit = maxBytes + 1;
    while (totalBytes < limit) {
      const chunkSize = Math.min(64 * 1024, limit - totalBytes);
      const buf = Buffer.allocUnsafe(chunkSize);
      const { bytesRead } = await handle.read(buf, 0, chunkSize, null);
      if (bytesRead === 0) {
        break;
      }
      chunks.push(bytesRead === chunkSize ? buf : buf.subarray(0, bytesRead));
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        return { ok: false, reason: "too-large", sizeBytes: totalBytes };
      }
    }
    return { ok: true, bytes: Buffer.concat(chunks, totalBytes) };
  } catch (error) {
    return {
      ok: false,
      reason: "read-error",
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function loadPendingImageFromFile(
  filePath: string,
  options?: { maxBytes?: number; index?: number },
): Promise<TuiImageAttachResult> {
  const maxBytes = options?.maxBytes ?? TUI_IMAGE_ATTACH_MAX_BYTES;
  const read = await readBoundedRegularFile(filePath, maxBytes);
  if (!read.ok) {
    if (read.reason === "not-found") {
      return { ok: false, error: `file not found: ${filePath}` };
    }
    if (read.reason === "not-regular-file") {
      return { ok: false, error: `not a regular file: ${filePath}` };
    }
    if (read.reason === "too-large") {
      const observedSize = read.sizeBytes ?? maxBytes + 1;
      return {
        ok: false,
        error: `${path.basename(filePath)} exceeds ${formatByteSize(maxBytes)} limit (${formatByteSize(observedSize)})`,
      };
    }
    return {
      ok: false,
      error: `could not read ${path.basename(filePath)}: ${read.error ?? "read failed"}`,
    };
  }
  return createPendingImageAttachmentFromBytes({
    bytes: read.bytes,
    fileName: path.basename(filePath),
    origin: "file",
    maxBytes,
    index: options?.index,
  });
}

export function toTuiChatAttachment(attachment: TuiPendingImageAttachment): TuiChatAttachment {
  return {
    type: "image",
    mimeType: attachment.mimeType,
    fileName: attachment.fileName,
    content: attachment.content,
    origin: attachment.origin,
    sizeBytes: attachment.sizeBytes,
    width: attachment.width,
    height: attachment.height,
  };
}

export function toTuiImageSource(attachment: TuiPendingImageAttachment): TuiImageSource {
  return {
    source: `data:${attachment.mimeType};base64,${attachment.content}`,
  };
}

export function formatPendingImagesBar(attachments: readonly TuiPendingImageAttachment[]): string {
  if (attachments.length === 0) {
    return "";
  }
  const chips = attachments.map(
    (item, idx) =>
      `[Image #${idx + 1}: ${item.fileName} · ${item.width}x${item.height} · ${formatByteSize(item.sizeBytes)}]`,
  );
  return `Attached: ${chips.join(" ")}  (Backspace on empty prompt removes last)`;
}
