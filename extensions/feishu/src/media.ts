import path from "node:path";
import type * as Lark from "@larksuiteoapi/node-sdk";
import { detectMime, mediaKindFromMime } from "openclaw/plugin-sdk/media-mime";
import {
  buildOutboundMediaLoadOptions,
  MEDIA_FFMPEG_MAX_AUDIO_DURATION_SECS,
  runFfmpeg,
  runFfprobe,
  transcodeAudioBufferToOpus,
  type OutboundMediaAccess,
} from "openclaw/plugin-sdk/media-runtime";
import type { SavedMedia } from "openclaw/plugin-sdk/media-store";
import type { ReplyPayloadTtsSupplement } from "openclaw/plugin-sdk/reply-payload";
import { writeExternalFileWithinRoot } from "openclaw/plugin-sdk/security-runtime";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolvePreferredOpenClawTmpDir, withTempWorkspace } from "openclaw/plugin-sdk/temp-path";
import type { ClawdbotConfig } from "../runtime-api.js";
import { resolveFeishuRuntimeAccount } from "./accounts.js";
import { raceWithTimeoutAndAbort } from "./async.js";
import { createFeishuClient } from "./client.js";
import { requestFeishuApi } from "./comment-shared.js";
import { normalizeFeishuExternalKey } from "./external-keys.js";
import { saveMediaStreamWithIdleTimeout } from "./media-chunk-idle.js";
import { getFeishuRuntime } from "./runtime.js";
import { runBeforeFeishuMessageDispatch } from "./send-context.js";
import { resolveFeishuSendTarget } from "./send-target.js";
import { sendReplyOrFallbackDirect } from "./send.js";
import type { FeishuSendResult } from "./types.js";

const FEISHU_MEDIA_HTTP_TIMEOUT_MS = 120_000;
const FEISHU_MAX_FILE_UPLOAD_BYTES = 30 * 1024 * 1024;
const FEISHU_MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024;
const FEISHU_VOICE_FILE_NAME = "voice.ogg";

const FEISHU_SUPPORTED_IMAGE_CONTENT_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/x-ms-bmp",
  "image/tiff",
  "image/tif",
  "image/heic",
  "image/x-icon",
  "image/ico",
  "image/vnd.microsoft.icon",
]);

const FEISHU_TRANSCODABLE_AUDIO_EXTS = new Set([
  ".aac",
  ".aiff",
  ".alac",
  ".amr",
  ".caf",
  ".flac",
  ".m4a",
  ".mp3",
  ".oga",
  ".wav",
  ".webm",
  ".wma",
]);

function createConfiguredFeishuMediaClient(
  params: { cfg: ClawdbotConfig; accountId?: string },
  httpTimeoutMs = FEISHU_MEDIA_HTTP_TIMEOUT_MS,
) {
  const account = resolveFeishuRuntimeAccount({ cfg: params.cfg, accountId: params.accountId });
  if (!account.configured) {
    throw new Error(`Feishu account "${account.accountId}" not configured`);
  }

  return createFeishuClient({ ...account, httpTimeoutMs });
}

type FeishuUploadResponse =
  | Awaited<ReturnType<Lark.Client["im"]["image"]["create"]>>
  | Awaited<ReturnType<Lark.Client["im"]["file"]["create"]>>;

type FeishuHeaderMap = Record<string, string | string[]>;
type FeishuMessageResourceDownloadType = "image" | "file" | "media";

function asHeaderMap(value: object | undefined): FeishuHeaderMap | undefined {
  if (!value) {
    return undefined;
  }
  const entries = Object.entries(value);
  if (entries.every(([, entry]) => typeof entry === "string" || Array.isArray(entry))) {
    return Object.fromEntries(entries) as FeishuHeaderMap;
  }
  return undefined;
}

function readHeaderValue(
  headers: Record<string, unknown> | undefined,
  name: string,
): string | undefined {
  if (!headers) {
    return undefined;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (normalizeLowercaseStringOrEmpty(key) !== normalizeLowercaseStringOrEmpty(name)) {
      continue;
    }
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
    if (Array.isArray(value)) {
      const first = value.find((entry) => typeof entry === "string" && entry.trim());
      if (typeof first === "string") {
        return first.trim();
      }
    }
  }
  return undefined;
}

function readHttpStatusFromError(error: unknown): number | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }

  const response = (error as { response?: unknown }).response;
  if (response && typeof response === "object") {
    const status = (response as { status?: unknown }).status;
    if (typeof status === "number") {
      return status;
    }
  }

  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : undefined;
}

function containsEastAsianScript(value: string): boolean {
  return /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(value);
}

function recoverUtf8FileNameFromLatin1Header(value: string): string {
  const recovered = Buffer.from(value, "latin1").toString("utf8");
  if (recovered !== value && !recovered.includes("\uFFFD") && containsEastAsianScript(recovered)) {
    return recovered;
  }
  return value;
}

function findDispositionParameter(value: string, name: string): string | undefined {
  let start = 0;
  let quoted = false;
  let escaped = false;
  for (let index = 0; index <= value.length; index++) {
    const char = value[index];
    if (index === value.length || (char === ";" && !quoted)) {
      const parameter = value.slice(start, index).trim();
      const separator = parameter.indexOf("=");
      if (separator >= 0 && parameter.slice(0, separator).trim().toLowerCase() === name) {
        return parameter.slice(separator + 1).trim();
      }
      start = index + 1;
      continue;
    }
    if (quoted && escaped) {
      escaped = false;
    } else if (quoted && char === "\\") {
      escaped = true;
    } else if (char === '"') {
      quoted = !quoted;
    }
  }
  return undefined;
}

function decodeDispositionFileName(value: string): string | undefined {
  const utf8Match = findDispositionParameter(value, "filename*")?.match(/^UTF-8''(.+)$/i);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^"(.*)"$/, "$1"));
    } catch {
      return utf8Match[1].trim().replace(/^"(.*)"$/, "$1");
    }
  }

  const plainValue = findDispositionParameter(value, "filename");
  let plainFileName: string | undefined;
  if (plainValue?.startsWith('"')) {
    plainFileName = plainValue
      .match(/^"((?:\\.|[^"\\])*)"$/s)?.[1]
      ?.replace(/\\(.)/gs, "$1")
      .trim();
  } else if (plainValue && /^[^";]*$/.test(plainValue)) {
    plainFileName = plainValue.trim();
  }
  return plainFileName ? recoverUtf8FileNameFromLatin1Header(plainFileName) : undefined;
}

async function saveMessageResourceWithType(params: {
  client: ReturnType<typeof createFeishuClient>;
  messageId: string;
  fileKey: string;
  type: FeishuMessageResourceDownloadType;
  maxBytes: number;
  originalFilename?: string;
}): Promise<SavedMedia> {
  const response = await params.client.im.messageResource.get({
    path: { message_id: params.messageId, file_key: params.fileKey },
    params: { type: params.type },
  });
  const headers = asHeaderMap(response.headers);
  const contentType = readHeaderValue(headers, "content-type");
  const disposition = readHeaderValue(headers, "content-disposition");
  const fileName = disposition ? decodeDispositionFileName(disposition) : undefined;
  return await saveMediaStreamWithIdleTimeout(
    response.getReadableStream(),
    contentType,
    params.maxBytes,
    fileName ??
      (params.originalFilename
        ? recoverUtf8FileNameFromLatin1Header(params.originalFilename)
        : undefined),
    FEISHU_MEDIA_HTTP_TIMEOUT_MS,
  );
}

export async function saveMessageResourceFeishu(params: {
  cfg: ClawdbotConfig;
  messageId: string;
  fileKey: string;
  type: "image" | "file";
  accountId?: string;
  maxBytes: number;
  originalFilename?: string;
}): Promise<SavedMedia> {
  const { cfg, messageId, fileKey, type, accountId, maxBytes, originalFilename } = params;
  const normalizedFileKey = normalizeFeishuExternalKey(fileKey);
  if (!normalizedFileKey) {
    throw new Error("Feishu message resource download failed: invalid file_key");
  }
  const client = createConfiguredFeishuMediaClient({ cfg, accountId });
  const request = {
    client,
    messageId,
    fileKey: normalizedFileKey,
    type,
    maxBytes,
    originalFilename,
  };

  try {
    return await saveMessageResourceWithType(request);
  } catch (err) {
    if (type !== "file" || readHttpStatusFromError(err) !== 502) {
      throw err;
    }
    try {
      return await saveMessageResourceWithType({ ...request, type: "media" });
    } catch {
      throw err;
    }
  }
}

export type SendMediaResult = FeishuSendResult & {
  voiceIntentDegradedToFile?: boolean;
};

function sanitizeFileNameForUpload(fileName: string): string {
  return fileName.replace(/[\p{Cc}"\\]/gu, "_");
}

type SendUploadedMediaParams = {
  cfg: ClawdbotConfig;
  to: string;
  replyToMessageId?: string;
  replyInThread?: boolean;
  allowTopLevelReplyFallback?: boolean;
  accountId?: string;
};

async function sendUploadedMediaFeishu(
  params: SendUploadedMediaParams,
  media: { image_key: string } | { file_key: string; image_key?: string },
  msgType: "image" | "file" | "audio" | "media" | "sticker",
): Promise<SendMediaResult> {
  const target = resolveFeishuSendTarget(params);
  const label = msgType === "image" ? "image" : "file";
  return sendReplyOrFallbackDirect(target, {
    ...params,
    content: JSON.stringify(media),
    msgType,
    directErrorPrefix: `Feishu ${label} send failed`,
    replyErrorPrefix: `Feishu ${label} reply failed`,
  });
}

export function sendStickerFeishu(
  params: SendUploadedMediaParams & { fileKey: string },
): Promise<SendMediaResult> {
  return sendUploadedMediaFeishu(params, { file_key: params.fileKey }, "sticker");
}

function detectFileType(fileName: string): "pdf" | "doc" | "xls" | "ppt" | "stream" {
  const ext = normalizeLowercaseStringOrEmpty(path.extname(fileName));
  switch (ext) {
    case ".pdf":
      return "pdf";
    case ".doc":
    case ".docx":
    case ".docm":
    case ".dotx":
    case ".dotm":
      return "doc";
    case ".xls":
    case ".xlsx":
    case ".xlsm":
    case ".xltx":
    case ".xltm":
    case ".xlsb":
      return "xls";
    case ".ppt":
    case ".pptx":
    case ".pptm":
    case ".ppsx":
    case ".ppsm":
    case ".potx":
    case ".potm":
      return "ppt";
    default:
      return "stream";
  }
}

const FEISHU_FILE_TYPE_BY_CONTENT_TYPE = new Map<string, "pdf" | "doc" | "xls" | "ppt">([
  ["application/pdf", "pdf"],
  ["application/msword", "doc"],
  ["application/vnd.ms-word.document.macroenabled.12", "doc"],
  ["application/vnd.ms-word.template.macroenabled.12", "doc"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "doc"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.template", "doc"],
  ["application/vnd.ms-excel", "xls"],
  ["application/vnd.ms-excel.sheet.macroenabled.12", "xls"],
  ["application/vnd.ms-excel.template.macroenabled.12", "xls"],
  ["application/vnd.ms-excel.sheet.binary.macroenabled.12", "xls"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xls"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.template", "xls"],
  ["application/vnd.ms-powerpoint", "ppt"],
  ["application/vnd.ms-powerpoint.presentation.macroenabled.12", "ppt"],
  ["application/vnd.ms-powerpoint.slideshow.macroenabled.12", "ppt"],
  ["application/vnd.ms-powerpoint.template.macroenabled.12", "ppt"],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "ppt"],
  ["application/vnd.openxmlformats-officedocument.presentationml.slideshow", "ppt"],
  ["application/vnd.openxmlformats-officedocument.presentationml.template", "ppt"],
]);

const FEISHU_VIDEO_CONTENT_TYPES = new Set([
  "video/mp4",
  "video/quicktime",
  "video/x-msvideo",
  "video/x-m4v",
]);
const FEISHU_OOXML_EXTS = new Set([
  ".docx",
  ".docm",
  ".dotx",
  ".dotm",
  ".xlsx",
  ".xlsm",
  ".xltx",
  ".xltm",
  ".xlsb",
  ".pptx",
  ".pptm",
  ".ppsx",
  ".ppsm",
  ".potx",
  ".potm",
]);
const FEISHU_LEGACY_OFFICE_EXTS = new Set([".doc", ".xls", ".ppt"]);

const CFB_SIGNATURE = Buffer.from("d0cf11e0a1b11ae1", "hex");
const CFB_END_OF_CHAIN = 0xfffffffe;
const CFB_NO_STREAM = 0xffffffff;
const FEISHU_FILE_TYPE_BY_CFB_STREAM = new Map<string, "doc" | "xls" | "ppt">([
  ["worddocument", "doc"],
  ["workbook", "xls"],
  ["book", "xls"],
  ["powerpoint document", "ppt"],
]);

function feishuFileTypeFromCfb(buffer: Buffer): "doc" | "xls" | "ppt" | undefined {
  if (buffer.length < 512 || !buffer.subarray(0, 8).equals(CFB_SIGNATURE)) {
    return undefined;
  }
  if (buffer.readUInt16LE(28) !== 0xfffe) {
    return undefined;
  }
  const majorVersion = buffer.readUInt16LE(26);
  const sectorShift = buffer.readUInt16LE(30);
  if (!((majorVersion === 3 && sectorShift === 9) || (majorVersion === 4 && sectorShift === 12))) {
    return undefined;
  }
  const sectorSize = 1 << sectorShift;
  const headerSize = majorVersion === 4 ? sectorSize : 512;
  if (buffer.length < headerSize + sectorSize) {
    return undefined;
  }
  const physicalSectors = Math.floor((buffer.length - headerSize) / sectorSize);
  const sectorOffset = (sectorId: number) => headerSize + sectorId * sectorSize;
  const hasSector = (sectorId: number) => sectorId < physicalSectors;

  const fatSectorIds: number[] = [];
  for (let offset = 76; offset < 512; offset += 4) {
    const sectorId = buffer.readUInt32LE(offset);
    if (sectorId !== CFB_NO_STREAM) {
      fatSectorIds.push(sectorId);
      if (fatSectorIds.length > physicalSectors) {
        return undefined;
      }
    }
  }
  const visitedDifatSectors = new Set<number>();
  let difatSectorId = buffer.readUInt32LE(68);
  while (difatSectorId !== CFB_END_OF_CHAIN && hasSector(difatSectorId)) {
    if (visitedDifatSectors.has(difatSectorId)) {
      return undefined;
    }
    visitedDifatSectors.add(difatSectorId);
    const offset = sectorOffset(difatSectorId);
    const entriesPerSector = sectorSize / 4;
    for (let index = 0; index < entriesPerSector - 1; index++) {
      const sectorId = buffer.readUInt32LE(offset + index * 4);
      if (sectorId !== CFB_NO_STREAM) {
        fatSectorIds.push(sectorId);
        if (fatSectorIds.length > physicalSectors) {
          return undefined;
        }
      }
    }
    difatSectorId = buffer.readUInt32LE(offset + sectorSize - 4);
  }
  if (difatSectorId !== CFB_END_OF_CHAIN && difatSectorId !== CFB_NO_STREAM) {
    return undefined;
  }

  const fatSectorIdSet = new Set(fatSectorIds);
  if (
    fatSectorIds.length > physicalSectors ||
    fatSectorIdSet.size !== fatSectorIds.length ||
    fatSectorIds.some((sectorId) => visitedDifatSectors.has(sectorId))
  ) {
    return undefined;
  }
  const fat: number[] = [];
  for (const fatSectorId of fatSectorIds) {
    if (!hasSector(fatSectorId)) {
      return undefined;
    }
    const offset = sectorOffset(fatSectorId);
    for (let index = 0; index < sectorSize / 4 && fat.length < physicalSectors; index++) {
      fat.push(buffer.readUInt32LE(offset + index * 4));
    }
  }

  type CfbDirectoryEntry = {
    name: string;
    nameValid: boolean;
    type: number;
    left: number;
    right: number;
    child: number;
  };
  const entries: CfbDirectoryEntry[] = [];
  const visitedDirectorySectors = new Set<number>();
  let directorySectorId = buffer.readUInt32LE(48);
  while (directorySectorId !== CFB_END_OF_CHAIN) {
    if (
      !hasSector(directorySectorId) ||
      visitedDirectorySectors.has(directorySectorId) ||
      fatSectorIdSet.has(directorySectorId) ||
      visitedDifatSectors.has(directorySectorId)
    ) {
      return undefined;
    }
    visitedDirectorySectors.add(directorySectorId);
    const offset = sectorOffset(directorySectorId);
    for (let entryOffset = offset; entryOffset < offset + sectorSize; entryOffset += 128) {
      const nameLength = buffer.readUInt16LE(entryOffset + 64);
      const nameValid =
        nameLength >= 2 &&
        nameLength <= 64 &&
        nameLength % 2 === 0 &&
        buffer.readUInt16LE(entryOffset + nameLength - 2) === 0;
      entries.push({
        name: nameValid
          ? buffer.toString("utf16le", entryOffset, entryOffset + nameLength - 2)
          : "",
        nameValid,
        type: buffer.readUInt8(entryOffset + 66),
        left: buffer.readUInt32LE(entryOffset + 68),
        right: buffer.readUInt32LE(entryOffset + 72),
        child: buffer.readUInt32LE(entryOffset + 76),
      });
    }
    const nextDirectorySectorId = fat[directorySectorId];
    if (nextDirectorySectorId === undefined) {
      return undefined;
    }
    directorySectorId = nextDirectorySectorId;
  }

  const root = entries[0];
  if (!root || root.type !== 5 || !root.nameValid || root.child === 0) {
    return undefined;
  }
  const fileTypes = new Set<"doc" | "xls" | "ppt">();
  const visitedEntries = new Set<number>([0]);
  const pending = [root.child];
  while (pending.length > 0) {
    const entryId = pending.pop() ?? CFB_NO_STREAM;
    if (entryId === CFB_NO_STREAM) {
      continue;
    }
    if (entryId >= entries.length || visitedEntries.has(entryId)) {
      return undefined;
    }
    visitedEntries.add(entryId);
    const entry = entries[entryId];
    if (!entry || !entry.nameValid || (entry.type !== 1 && entry.type !== 2)) {
      return undefined;
    }
    pending.push(entry.left, entry.right);
    if (entry.type === 2) {
      const fileType = FEISHU_FILE_TYPE_BY_CFB_STREAM.get(entry.name.toLowerCase());
      if (fileType) {
        fileTypes.add(fileType);
      }
    }
  }
  return fileTypes.size === 1 ? [...fileTypes][0] : undefined;
}

type FeishuMedia = {
  buffer: Buffer;
  fileName: string;
  contentType?: string;
};

async function resolveFeishuOutboundMediaKind(params: FeishuMedia): Promise<{
  fileType?: "opus" | "mp4" | "pdf" | "doc" | "xls" | "ppt" | "stream";
  msgType: "image" | "file" | "audio" | "media";
}> {
  const { buffer, fileName, contentType } = params;
  const ext = normalizeLowercaseStringOrEmpty(path.extname(fileName));
  const detectedContentType = (await detectMime({ buffer })) ?? "";
  if (FEISHU_SUPPORTED_IMAGE_CONTENT_TYPES.has(detectedContentType)) {
    return { msgType: "image" };
  }

  if (isOggOpusAudio(buffer)) {
    return { fileType: "opus", msgType: "audio" };
  }

  const cfbFileType = feishuFileTypeFromCfb(buffer);
  if (cfbFileType) {
    return { fileType: cfbFileType, msgType: "file" };
  }

  const loaderContentType = normalizeLowercaseStringOrEmpty(contentType).split(";")[0]?.trim();
  for (const candidateContentType of [detectedContentType, loaderContentType]) {
    const fileType = candidateContentType
      ? FEISHU_FILE_TYPE_BY_CONTENT_TYPE.get(candidateContentType)
      : undefined;
    if (fileType) {
      return { fileType, msgType: "file" };
    }
  }
  const audioDisambiguated =
    loaderContentType?.startsWith("audio/") === true ||
    detectedContentType.startsWith("audio/") ||
    detectedContentType === "application/ogg" ||
    ext === ".m4a" ||
    ext === ".m4b";
  for (const candidateContentType of [detectedContentType, loaderContentType]) {
    if (!candidateContentType || !FEISHU_VIDEO_CONTENT_TYPES.has(candidateContentType)) {
      continue;
    }
    if (candidateContentType === "video/mp4" && audioDisambiguated) {
      continue;
    }
    return { fileType: "mp4", msgType: "media" };
  }

  const sniffedDefiniteType =
    detectedContentType !== "" && detectedContentType !== "application/octet-stream";
  if (
    !audioDisambiguated &&
    !sniffedDefiniteType &&
    [".mp4", ".mov", ".avi", ".m4v"].includes(ext)
  ) {
    return { fileType: "mp4", msgType: "media" };
  }

  if (sniffedDefiniteType) {
    const containerRescue =
      (detectedContentType === "application/zip" && FEISHU_OOXML_EXTS.has(ext)) ||
      (detectedContentType === "application/x-cfb" && FEISHU_LEGACY_OFFICE_EXTS.has(ext));
    return { fileType: containerRescue ? detectFileType(fileName) : "stream", msgType: "file" };
  }

  return { fileType: detectFileType(fileName), msgType: "file" };
}

function assertFeishuUploadWithinEnvelope(params: {
  buffer: Buffer;
  mediaMaxBytes: number;
  msgType: "image" | "file" | "audio" | "media";
}): void {
  if (params.buffer.byteLength === 0) {
    throw new Error("Feishu attachments cannot be empty");
  }
  const maxBytes =
    params.msgType === "image"
      ? Math.min(params.mediaMaxBytes, FEISHU_MAX_IMAGE_UPLOAD_BYTES)
      : params.mediaMaxBytes;
  if (params.buffer.byteLength > maxBytes) {
    const label = params.msgType === "image" ? "image" : "file";
    throw new Error(`Feishu ${label} exceeds its ${String(maxBytes)}-byte upload limit`);
  }
}

function isOggOpusAudio(buffer: Buffer): boolean {
  const segmentCount = buffer[26];
  if (!segmentCount || buffer.toString("latin1", 0, 4) !== "OggS") {
    return false;
  }
  const packetOffset = 27 + segmentCount;
  return (
    buffer.length >= packetOffset + 19 &&
    buffer.toString("latin1", packetOffset, packetOffset + 8) === "OpusHead"
  );
}

function isFeishuNativeVoiceAudio(params: { fileName: string; contentType?: string }): boolean {
  const ext = normalizeLowercaseStringOrEmpty(path.extname(params.fileName));
  const contentType = normalizeLowercaseStringOrEmpty(params.contentType);
  return (
    ext === ".opus" || ext === ".ogg" || contentType === "audio/ogg" || contentType === "audio/opus"
  );
}

function normalizeMediaNameForExtension(raw: string): string {
  try {
    return new URL(raw).pathname;
  } catch {
    return raw.split(/[?#]/, 1)[0] ?? raw;
  }
}

export function shouldSuppressFeishuTextForVoiceMedia(params: {
  mediaUrl?: string;
  fileName?: string;
  contentType?: string;
  audioAsVoice?: boolean;
  ttsSupplement?: ReplyPayloadTtsSupplement;
}): boolean {
  if (params.ttsSupplement) {
    return params.ttsSupplement.visibleTextAlreadyDelivered === true;
  }

  if (params.audioAsVoice === true) {
    return true;
  }

  if (
    params.fileName &&
    isFeishuNativeVoiceAudio({
      fileName: params.fileName,
      contentType: params.contentType,
    })
  ) {
    return true;
  }
  if (!params.mediaUrl) {
    return false;
  }
  return isFeishuNativeVoiceAudio({
    fileName: normalizeMediaNameForExtension(params.mediaUrl),
    contentType: params.contentType,
  });
}

async function probeMediaDurationMs(params: FeishuMedia): Promise<number | undefined> {
  try {
    return await withTempWorkspace(
      { rootDir: resolvePreferredOpenClawTmpDir(), prefix: "feishu-media-probe-" },
      async (workspace) => {
        const ext = normalizeLowercaseStringOrEmpty(path.extname(params.fileName));
        const inferredExt =
          ext && ext.length <= 12
            ? ext
            : mediaKindFromMime(params.contentType) === "video"
              ? ".mp4"
              : ".ogg";
        const inputPath = await workspace.write(`input${inferredExt}`, params.buffer);
        const stdout = await runFfprobe(
          ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", inputPath],
          { timeoutMs: 5_000 },
        );
        const seconds = Number.parseFloat(stdout.trim());
        if (!Number.isFinite(seconds) || seconds <= 0) {
          return undefined;
        }
        return Math.max(1, Math.round(seconds * 1000));
      },
    );
  } catch (err) {
    console.warn("[feishu] failed to check media duration; upload will omit it:", err);
    return undefined;
  }
}

async function prepareVideoCover(
  buffer: Buffer,
  maxBytes: number,
  uploadImage: (image: Buffer) => Promise<string>,
): Promise<string | undefined> {
  try {
    const cover = await withTempWorkspace(
      { rootDir: resolvePreferredOpenClawTmpDir(), prefix: "feishu-video-cover-" },
      async (workspace) => {
        const input = await workspace.write("video", buffer);
        await writeExternalFileWithinRoot({
          rootDir: workspace.dir,
          path: "cover.jpg",
          write: async (output) => {
            await runFfmpeg(
              [
                "-y",
                "-i",
                input,
                "-frames:v",
                "1",
                "-vf",
                "scale=1280:720:force_original_aspect_ratio=decrease",
                "-c:v",
                "mjpeg",
                "-f",
                "image2",
                "-fs",
                String(maxBytes + 1),
                output,
              ],
              { timeoutMs: 5_000 },
            );
          },
        });
        return workspace.read("cover.jpg");
      },
    );
    if (!cover.length || cover.length > maxBytes) {
      throw new Error("Video cover is empty or exceeds the image upload limit");
    }
    const result = await raceWithTimeoutAndAbort(uploadImage(cover), { timeoutMs: 5_000 });
    if (result.status !== "resolved") {
      throw new Error("Video cover upload timed out");
    }
    return result.value;
  } catch (err) {
    console.warn("[feishu] video cover unavailable; sending file:", String(err));
    return undefined;
  }
}

export async function sendMediaFeishu(
  params: SendUploadedMediaParams & {
    mediaUrl?: string;
    mediaBuffer?: Buffer;
    fileName?: string;
    mediaAccess?: OutboundMediaAccess;
    mediaLocalRoots?: readonly string[];
    mediaReadFile?: OutboundMediaAccess["readFile"];
    audioAsVoice?: boolean;
  },
): Promise<SendMediaResult> {
  const { cfg, mediaUrl, mediaBuffer, fileName, accountId, mediaLocalRoots, audioAsVoice } = params;
  const account = await runBeforeFeishuMessageDispatch(() => {
    const resolved = resolveFeishuRuntimeAccount({ cfg, accountId });
    if (!resolved.configured) {
      throw new Error(`Feishu account "${resolved.accountId}" not configured`);
    }
    return resolved;
  });
  const mediaMaxBytes = Math.min(
    (account.config?.mediaMaxMb ?? 30) * 1024 * 1024,
    FEISHU_MAX_FILE_UPLOAD_BYTES,
  );

  const loaded = await runBeforeFeishuMessageDispatch(async () => {
    if (mediaBuffer) {
      const name = fileName ?? "file";
      return { buffer: mediaBuffer, fileName: name, sourceFileName: name, contentType: undefined };
    }
    if (mediaUrl) {
      const media = await getFeishuRuntime().media.loadWebMedia(
        mediaUrl,
        buildOutboundMediaLoadOptions({
          maxBytes: mediaMaxBytes,
          mediaAccess: params.mediaAccess,
          mediaLocalRoots,
          mediaReadFile: params.mediaReadFile,
          optimizeImages: false,
        }),
      );
      return {
        buffer: media.buffer,
        fileName: fileName ?? media.fileName ?? "file",
        sourceFileName: media.fileName ?? "file",
        contentType: media.contentType,
      };
    }
    throw new Error("Either mediaUrl or mediaBuffer must be provided");
  });
  const loadedRouting = await runBeforeFeishuMessageDispatch(() =>
    resolveFeishuOutboundMediaKind({ ...loaded, fileName: loaded.sourceFileName }),
  );
  await runBeforeFeishuMessageDispatch(() =>
    assertFeishuUploadWithinEnvelope({
      buffer: loaded.buffer,
      mediaMaxBytes,
      msgType: loadedRouting.msgType,
    }),
  );

  const prepared = await runBeforeFeishuMessageDispatch(async () => {
    if (isOggOpusAudio(loaded.buffer) || audioAsVoice !== true) {
      return loaded;
    }
    const ext = normalizeLowercaseStringOrEmpty(path.extname(loaded.sourceFileName));
    const contentType = normalizeLowercaseStringOrEmpty(loaded.contentType);
    if (!FEISHU_TRANSCODABLE_AUDIO_EXTS.has(ext) && mediaKindFromMime(contentType) !== "audio") {
      return loaded;
    }
    try {
      return {
        buffer: await transcodeAudioBufferToOpus({
          audioBuffer: loaded.buffer,
          inputFileName: loaded.sourceFileName,
          tempPrefix: "feishu-voice-",
          outputFileName: FEISHU_VOICE_FILE_NAME,
          sampleRateHz: 48_000,
          bitrate: "64k",
          channels: 1,
          maxDurationSeconds: MEDIA_FFMPEG_MAX_AUDIO_DURATION_SECS,
        }),
        fileName: FEISHU_VOICE_FILE_NAME,
        sourceFileName: FEISHU_VOICE_FILE_NAME,
        contentType: "audio/ogg",
      };
    } catch (err) {
      console.warn(
        `[feishu] audioAsVoice transcode failed; sending ${loaded.sourceFileName} as a file attachment:`,
        err,
      );
      return loaded;
    }
  });
  const { buffer, fileName: name, sourceFileName, contentType } = prepared;

  const routing =
    prepared.buffer === loaded.buffer &&
    prepared.fileName === loaded.fileName &&
    prepared.contentType === loaded.contentType
      ? loadedRouting
      : await runBeforeFeishuMessageDispatch(() =>
          resolveFeishuOutboundMediaKind({ buffer, fileName: sourceFileName, contentType }),
        );
  const voiceIntentDegradedToFile =
    routing.msgType !== "audio" &&
    shouldSuppressFeishuTextForVoiceMedia({ mediaUrl, audioAsVoice });

  await runBeforeFeishuMessageDispatch(() =>
    assertFeishuUploadWithinEnvelope({ buffer, mediaMaxBytes, msgType: routing.msgType }),
  );

  const durationMs =
    routing.msgType === "audio" || routing.msgType === "media"
      ? await probeMediaDurationMs({ buffer, fileName: sourceFileName, contentType })
      : undefined;
  const upload = (uploadBuffer: Buffer, isImage: boolean, httpTimeoutMs?: number) =>
    runBeforeFeishuMessageDispatch(async () => {
      const client = createConfiguredFeishuMediaClient({ cfg, accountId }, httpTimeoutMs);
      const errorPrefix = `Feishu ${isImage ? "image" : "file"} upload failed`;
      const response = await requestFeishuApi<FeishuUploadResponse>(
        () =>
          isImage
            ? client.im.image.create({ data: { image_type: "message", image: uploadBuffer } })
            : client.im.file.create({
                data: {
                  file_type: routing.fileType ?? "stream",
                  file_name: sanitizeFileNameForUpload(name),
                  file: uploadBuffer,
                  ...(durationMs !== undefined ? { duration: durationMs } : {}),
                },
              }),
        errorPrefix,
        { includeNestedErrorLogId: true },
      );
      const keyName = isImage ? "image_key" : "file_key";
      if (!response) {
        throw new Error(`${errorPrefix}: empty response`);
      }

      const wrappedResponse = response as {
        image_key?: string;
        file_key?: string;
        code?: number;
        msg?: string;
        data?: Partial<Record<"image_key" | "file_key", string>>;
      };
      if (wrappedResponse.code !== undefined && wrappedResponse.code !== 0) {
        throw new Error(`${errorPrefix}: ${wrappedResponse.msg || `code ${wrappedResponse.code}`}`);
      }

      const key = wrappedResponse[keyName] ?? wrappedResponse.data?.[keyName];
      if (!key) {
        throw new Error(`${errorPrefix}: no ${keyName} returned`);
      }
      return key;
    });
  const key = await upload(buffer, routing.msgType === "image");
  const imageKey =
    routing.msgType === "media"
      ? await prepareVideoCover(
          buffer,
          Math.min(mediaMaxBytes, FEISHU_MAX_IMAGE_UPLOAD_BYTES),
          (image) => upload(image, true, 5_000),
        )
      : undefined;
  const media =
    routing.msgType === "image"
      ? { image_key: key }
      : { file_key: key, ...(imageKey ? { image_key: imageKey } : {}) };
  const result = await sendUploadedMediaFeishu(
    params,
    media,
    routing.msgType === "media" && !imageKey ? "file" : routing.msgType,
  );
  return {
    ...result,
    ...(voiceIntentDegradedToFile ? { voiceIntentDegradedToFile: true } : {}),
  };
}
