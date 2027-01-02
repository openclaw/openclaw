import { createHash } from "node:crypto";
import type { MediaKind } from "@openclaw/media-core/constants";
import {
  getFileExtension,
  kindFromMime,
  mimeTypeFromFilePath,
  normalizeMimeType,
} from "@openclaw/media-core/mime";
import {
  HOST_READ_EPUB_MAX_ENTRIES,
  HOST_READ_EPUB_MAX_UNCOMPRESSED_BYTES,
  isAllowedHostReadEpub,
} from "./host-read-epub.js";
import { HostReadMediaTypeError } from "./local-media-access.js";
import { confirmPatchMime, PATCH_MIME } from "./patch-media.js";

const HOST_READ_TEXT_PLAIN_ALIASES = new Set([
  "text/csv",
  "text/markdown",
  "text/plain",
  "application/json",
  "application/yaml",
]);
const HOST_READ_ALLOWED_DOCUMENT_MIMES = new Set([
  "application/msword",
  "application/pdf",
  "application/vnd.ms-excel",
  "application/vnd.ms-excel.sheet.macroenabled.12",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/gzip",
  "application/x-7z-compressed",
  "application/x-tar",
  "application/zip",
  ...HOST_READ_TEXT_PLAIN_ALIASES,
]);
const HOST_READ_DECLARED_TEXT_MIMES = new Set([...HOST_READ_TEXT_PLAIN_ALIASES, "text/html"]);
export const HOST_READ_DECLARED_TEXT_ERROR =
  "hostReadCapability permits only validated plain-text documents " +
  "and validated HTML reports with generated provenance or explicit publication for local reads";

function textPrintableRatio(text: string): number {
  let printable = 0;
  let total = 0;
  for (const char of text) {
    total += 1;
    const code = char.codePointAt(0) ?? 0;
    if (code === 9 || code === 10 || code === 13 || (code >= 32 && (code < 0x7f || code > 0x9f))) {
      printable += 1;
    }
  }
  return total === 0 ? 0 : printable / total;
}

function hasSingleByteTextShape(buffer: Buffer): boolean {
  if (buffer.length === 0) {
    return true;
  }
  let asciiText = 0;
  let control = 0;
  for (const byte of buffer) {
    if (byte === 9 || byte === 10 || byte === 13 || (byte >= 0x20 && byte <= 0x7e)) {
      asciiText += 1;
      continue;
    }
    if (byte < 0x20 || byte === 0x7f) {
      control += 1;
    }
  }
  const total = buffer.length;
  const highBytes = total - asciiText - control;
  return control === 0 && asciiText / total >= 0.7 && highBytes / total <= 0.3;
}

function decodeHostReadText(buffer: Buffer): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    if (!hasSingleByteTextShape(buffer)) {
      return undefined;
    }
    return new TextDecoder("latin1").decode(buffer);
  }
}

function decodeHostReadCsv(buffer: Buffer, filePath?: string): string | undefined {
  if (getFileExtension(filePath) !== ".csv") {
    return undefined;
  }
  let text: string;
  try {
    text = new TextDecoder("shift_jis", { fatal: true }).decode(buffer);
  } catch {
    return undefined;
  }
  if (textPrintableRatio(text) !== 1) {
    return undefined;
  }
  let state: "start" | "plain" | "quoted" | "closed" = "start";
  let columns = 1;
  let width = 0;
  let rows = 0;
  for (let index = 0; index <= text.length; index += 1) {
    const char = text[index];
    if (state === "quoted") {
      if (char === undefined) {
        return undefined;
      }
      if (char === '"') {
        if (text[index + 1] === '"') {
          index += 1;
        } else {
          state = "closed";
        }
      }
      continue;
    }
    if (char === undefined || char === "\r" || char === "\n") {
      if (char === undefined && columns === 1 && state === "start") {
        break;
      }
      width ||= columns;
      if (columns < 2 || columns !== width) {
        return undefined;
      }
      rows += 1;
      columns = 1;
      state = "start";
      if (char === "\r" && text[index + 1] === "\n") {
        index += 1;
      }
    } else if (char === ",") {
      columns += 1;
      state = "start";
    } else if (char === '"' && state === "start") {
      state = "quoted";
    } else if (char === '"' || state === "closed") {
      return undefined;
    } else {
      state = "plain";
    }
  }
  return rows >= 2 ? text : undefined;
}

function getValidatedHostReadText(buffer?: Buffer, filePath?: string): string | undefined {
  if (!buffer) {
    return undefined;
  }
  if (buffer.length === 0) {
    return "";
  }
  const text = decodeHostReadText(buffer);
  if (text !== undefined && textPrintableRatio(text) > 0.95) {
    return text;
  }
  return decodeHostReadCsv(buffer, filePath);
}

function hasHtmlDocumentShape(text: string): boolean {
  const sample = text.trimStart().slice(0, 8192);
  return /^(?:<!doctype\s+html\b|<html\b)/iu.test(sample) || /<\/(?:html|body)>/iu.test(sample);
}

export type HostReadHtmlTrust =
  | { source: "temp-root" }
  | { source: "outbound"; expectedSha256: string; expectedSize: number };

function isAllowedHostReadHtml(params: {
  sniffedContentType?: string;
  buffer?: Buffer;
  trustedGeneratedHtmlPath?: HostReadHtmlTrust;
  explicitHtmlPublication?: boolean;
}): boolean {
  const sniffedMime = normalizeMimeType(params.sniffedContentType);
  if (sniffedMime && sniffedMime !== "text/html") {
    return false;
  }
  if (!params.trustedGeneratedHtmlPath && !params.explicitHtmlPublication) {
    return false;
  }
  const text = getValidatedHostReadText(params.buffer);
  if (text === undefined || !hasHtmlDocumentShape(text)) {
    return false;
  }
  if (params.explicitHtmlPublication || params.trustedGeneratedHtmlPath?.source === "temp-root") {
    return true;
  }
  return (
    params.trustedGeneratedHtmlPath?.source === "outbound" &&
    params.buffer?.length === params.trustedGeneratedHtmlPath.expectedSize &&
    createHash("sha256").update(params.buffer).digest("hex") ===
      params.trustedGeneratedHtmlPath.expectedSha256
  );
}

function isAllowedHostReadTextAlias(mime: string | undefined, filePath?: string): boolean {
  if (!mime || !HOST_READ_TEXT_PLAIN_ALIASES.has(mime)) {
    return false;
  }
  return mime !== "text/plain" || getFileExtension(filePath) === ".txt";
}

export async function assertHostReadMediaAllowed(params: {
  sniffedContentType?: string;
  contentType?: string;
  filePath?: string;
  kind: MediaKind | undefined;
  buffer?: Buffer;
  trustedGeneratedHtmlPath?: HostReadHtmlTrust;
  explicitHtmlPublication?: boolean;
}): Promise<void> {
  const declaredMime = normalizeMimeType(mimeTypeFromFilePath(params.filePath));
  const normalizedMime = normalizeMimeType(params.contentType);
  if (declaredMime && HOST_READ_DECLARED_TEXT_MIMES.has(declaredMime)) {
    if (
      declaredMime === "text/html" &&
      isAllowedHostReadHtml({
        sniffedContentType: params.sniffedContentType,
        buffer: params.buffer,
        trustedGeneratedHtmlPath: params.trustedGeneratedHtmlPath,
        explicitHtmlPublication: params.explicitHtmlPublication,
      })
    ) {
      return;
    }
    if (
      isAllowedHostReadTextAlias(declaredMime, params.filePath) &&
      !params.sniffedContentType &&
      params.buffer &&
      getValidatedHostReadText(params.buffer, params.filePath) !== undefined
    ) {
      return;
    }
    throw new HostReadMediaTypeError(HOST_READ_DECLARED_TEXT_ERROR);
  }
  if (
    normalizedMime === PATCH_MIME &&
    !params.sniffedContentType &&
    params.buffer &&
    confirmPatchMime(params.filePath, params.buffer) === PATCH_MIME
  ) {
    return;
  }
  const sniffedKind = kindFromMime(params.sniffedContentType);
  if (sniffedKind === "image" || sniffedKind === "audio" || sniffedKind === "video") {
    return;
  }
  const sniffedMime = normalizeMimeType(params.sniffedContentType);
  if (
    sniffedKind === "document" &&
    sniffedMime &&
    HOST_READ_ALLOWED_DOCUMENT_MIMES.has(sniffedMime)
  ) {
    return;
  }
  if (sniffedKind === "document" && sniffedMime === "application/epub+zip") {
    if (await isAllowedHostReadEpub(params.buffer)) {
      return;
    }
    throw new HostReadMediaTypeError(
      `Host-local EPUB attachments must be a valid EPUB ZIP with safe entry paths, a ` +
        `META-INF/container.xml entry, at most ${HOST_READ_EPUB_MAX_ENTRIES} entries, and at most ` +
        `${HOST_READ_EPUB_MAX_UNCOMPRESSED_BYTES / (1024 * 1024 * 1024)} GiB of declared uncompressed size. ` +
        "Re-export the book or attach another copy.",
      "epub-invalid",
    );
  }
  if (
    sniffedMime === "application/x-cfb" &&
    [".doc", ".ppt", ".xls"].includes(getFileExtension(params.filePath) ?? "")
  ) {
    return;
  }
  if (
    !sniffedMime &&
    normalizedMime &&
    isAllowedHostReadTextAlias(normalizedMime, params.filePath) &&
    params.buffer &&
    getValidatedHostReadText(params.buffer, params.filePath) !== undefined
  ) {
    return;
  }
  if (
    params.kind === "document" &&
    normalizedMime &&
    HOST_READ_ALLOWED_DOCUMENT_MIMES.has(normalizedMime)
  ) {
    throw new HostReadMediaTypeError(
      `Host-local media sends require buffer-verified media/document types (got fallback ${normalizedMime}).`,
    );
  }
  throw new HostReadMediaTypeError(
    `Host-local media sends only allow buffer-verified images, audio, video, PDF, Office documents, archives, and validated plain-text documents (got ${sniffedMime ?? normalizedMime ?? "unknown"}).`,
  );
}
