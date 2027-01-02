import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import {
  createAsyncLock,
  readFileHandleBounded,
  sanitizeUntrustedFileName,
} from "@openclaw/fs-safe/advanced";
import { getFsSafeNativeConfig } from "@openclaw/fs-safe/config";
import { fileStore, type FileStorePruneOptions } from "@openclaw/fs-safe/store";
import {
  basenameFromAnyPath,
  extnameFromAnyPath,
  nameFromAnyPath,
} from "@openclaw/media-core/file-name";
import {
  detectMime,
  extensionForMime,
  getFileExtension,
  isZipContainerMime,
  normalizeMimeType,
} from "@openclaw/media-core/mime";
import { hasHttpUrlPrefix } from "@openclaw/net-policy/url-protocol";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { DEFAULT_WORKER_PENDING_BYTES, WorkerTaskError } from "@openclaw/worker-runtime";
import {
  assertFsSafeFilesystemSuccess,
  runFsSafeFilesystemTask,
  runFsSafeStoreOperation,
} from "../infra/fs-safe-filesystem-worker.js";
import { FsSafeError, isPathInside, type OpenResult } from "../infra/fs-safe.js";
import { writeSiblingTempFile } from "../infra/sibling-temp-file.js";
import { createWorkerMutationAuthority } from "../infra/worker-mutation-authority.js";
import { captureChannelReadScope } from "../shared/channel-read-authority.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { pruneGeneratedHtmlProvenance } from "./generated-html-provenance.js";
import { MEDIA_HARDLINK_MESSAGE } from "./hardlink-error.js";
import { getMediaDir } from "./store-path.js";
import { deleteInboundImageDerivatives } from "./store.image-derivatives.js";
import { MEDIA_FILE_MODE, SaveMediaSourceError } from "./store.shared.js";

export { getMediaDir } from "./store-path.js";

export const MEDIA_MAX_BYTES = 5 * 1024 * 1024;
export const PLAYBACK_TRANSCODE_SUBDIR = "playback-transcode";

const MANAGED_OUTGOING_SUBDIR = "outgoing";
const OUTBOUND_STAGING_SUBDIR = "outbound";
const OUTBOUND_STAGING_TTL_MS = 24 * 60 * 60_000;
const PLAYBACK_TRANSCODE_MAX_CACHE_BYTES = 512 * 1024 * 1024;
const PLAYBACK_TRANSCODE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_TTL_MS = 2 * 60 * 1000;
const queuePlaybackCacheOperation = createAsyncLock();
type CleanOldMediaOptions = {
  recursive?: boolean;
  pruneEmptyDirs?: boolean;
};

function resolveMediaSubdir(subdir: string, caller: string): string {
  if (typeof subdir !== "string") {
    throw new Error(`${caller}: unsafe media subdir: ${JSON.stringify(subdir)}`);
  }
  if (!subdir || subdir === ".") {
    return "";
  }
  if (
    subdir.includes("\0") ||
    path.isAbsolute(subdir) ||
    path.posix.isAbsolute(subdir) ||
    path.win32.isAbsolute(subdir)
  ) {
    throw new Error(`${caller}: unsafe media subdir: ${JSON.stringify(subdir)}`);
  }
  const segments = subdir.split(/[\\/]+/u);
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error(`${caller}: unsafe media subdir: ${JSON.stringify(subdir)}`);
  }
  return path.posix.join(...segments);
}

function resolveMediaScopedDir(subdir: string, caller: string): string {
  const mediaDir = getMediaDir();
  const safeSubdir = resolveMediaSubdir(subdir, caller);
  const dir = safeSubdir ? path.join(mediaDir, safeSubdir) : mediaDir;
  if (!isPathInside(mediaDir, dir)) {
    throw new Error(`${caller}: media subdir escapes media directory: ${JSON.stringify(subdir)}`);
  }
  return dir;
}

function resolveMediaRelativePath(id: string, subdir: string, caller: string): string {
  if (!id || id.includes("/") || id.includes("\\") || id.includes("\0") || id === "..") {
    throw new Error(`${caller}: unsafe media ID: ${JSON.stringify(id)}`);
  }
  const safeSubdir = resolveMediaSubdir(subdir, caller);
  return safeSubdir ? path.posix.join(safeSubdir, id) : id;
}

function openMediaStore(maxBytes = MEDIA_MAX_BYTES, rootDir = getMediaDir()) {
  return fileStore({
    allowDrvfsRenameRecovery: true,
    rootDir,
    dirMode: 0o700,
    maxBytes,
    mode: MEDIA_FILE_MODE,
  });
}

function sanitizeFilename(name: string): string {
  const base = sanitizeUntrustedFileName(name, "_").normalize("NFC");
  const sanitized = base.replace(/[^\p{L}\p{N}._-]+/gu, "_");
  return truncateUtf16Safe(sanitized.replace(/_+/g, "_").replace(/^_|_$/g, ""), 60);
}

export function extractOriginalFilename(filePath: string): string {
  const basename = basenameFromAnyPath(filePath);
  if (!basename) {
    return "file.bin";
  }

  const ext = extnameFromAnyPath(basename);
  const nameWithoutExt = path.basename(basename, ext);

  const match = nameWithoutExt.match(
    /^(.+)---[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i,
  );
  if (match?.[1]) {
    return `${match[1]}${ext}`;
  }

  return basename;
}

export async function ensureMediaDir() {
  const mediaDir = getMediaDir();
  await fs.mkdir(mediaDir, { recursive: true, mode: 0o700 });
  return mediaDir;
}

function findErrorWithCode(err: unknown, code: string): NodeJS.ErrnoException | undefined {
  if (!(err instanceof Error)) {
    return undefined;
  }
  if ("code" in err && err.code === code) {
    return err as NodeJS.ErrnoException;
  }
  return findErrorWithCode(err.cause, code);
}

function rethrowMediaWriteError(error: unknown): never {
  throw findErrorWithCode(error, "ENOSPC") ?? error;
}

function pruneMediaStore(options: FileStorePruneOptions, rootDir = getMediaDir()): Promise<void> {
  return runFsSafeStoreOperation({ type: "prune-store", rootDir, options });
}

async function prunePlaybackTranscodeCacheToSize(): Promise<void> {
  const dir = resolveMediaScopedDir(PLAYBACK_TRANSCODE_SUBDIR, "prunePlaybackTranscodeCacheToSize");
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
    if (!findErrorWithCode(error, "ENOENT")) {
      throw error;
    }
    return [];
  });
  const files = (
    await Promise.all(
      entries.map(async (entry) => {
        if (!entry.isFile() || entry.name.startsWith(".")) {
          return null;
        }
        const stat = await fs.lstat(path.join(dir, entry.name)).catch((error: unknown) => {
          if (!findErrorWithCode(error, "ENOENT")) {
            throw error;
          }
          return null;
        });
        return stat?.isFile() ? { name: entry.name, size: stat.size, mtimeMs: stat.mtimeMs } : null;
      }),
    )
  )
    .filter((entry): entry is { name: string; size: number; mtimeMs: number } => Boolean(entry))
    .toSorted((left, right) => left.mtimeMs - right.mtimeMs || left.name.localeCompare(right.name));
  let totalBytes = files.reduce((total, file) => total + file.size, 0);
  for (const file of files) {
    if (totalBytes <= PLAYBACK_TRANSCODE_MAX_CACHE_BYTES) {
      break;
    }
    const relativePath = resolveMediaRelativePath(
      file.name,
      PLAYBACK_TRANSCODE_SUBDIR,
      "prunePlaybackTranscodeCacheToSize",
    );
    await runFsSafeStoreOperation({
      type: "remove-store-file",
      rootDir: getMediaDir(),
      relativePath,
    }).catch((error: unknown) => {
      if (!findErrorWithCode(error, "ENOENT") && !findErrorWithCode(error, "not-found")) {
        throw error;
      }
    });
    totalBytes -= file.size;
  }
}

// Each turn owns a separate sweep root. Keep its original mtime so the next
// sweep can expire it immediately after settlement, including after a restart.
const activeInputRoots = resolveGlobalSingleton(
  Symbol.for("openclaw.media.activeInputRoots"),
  () => new Set<string>(),
);

export function allocateHostInputRoot(turnSettled?: Promise<void>): string {
  const dir = path.join(getMediaDir(), `turn-input-${crypto.randomUUID()}`);
  if (turnSettled) {
    activeInputRoots.add(dir);
    const release = () => activeInputRoots.delete(dir);
    void turnSettled.then(release, release);
  }
  return dir;
}

async function pruneNonPlaybackMedia(ttlMs: number, options: CleanOldMediaOptions): Promise<void> {
  if (options.recursive === false) {
    await pruneMediaStore({ ttlMs, recursive: false, maxDepth: 0 });
    return;
  }
  const mediaDir = getMediaDir();
  await pruneMediaStore({ ttlMs, recursive: false, maxDepth: 0 });
  const entries = await fs.readdir(mediaDir, { withFileTypes: true }).catch((error: unknown) => {
    if (!findErrorWithCode(error, "ENOENT")) {
      throw error;
    }
    return [];
  });
  for (const entry of entries) {
    if (
      !entry.isDirectory() ||
      entry.name === PLAYBACK_TRANSCODE_SUBDIR ||
      entry.name === MANAGED_OUTGOING_SUBDIR
    ) {
      continue;
    }
    const scopedDir = path.join(mediaDir, entry.name);
    if (activeInputRoots.has(scopedDir)) {
      continue;
    }
    const recursive = options.recursive === true;
    await pruneMediaStore(
      {
        ttlMs,
        recursive,
        maxDepth: recursive ? undefined : 0,
        pruneEmptyDirs: options.pruneEmptyDirs,
      },
      scopedDir,
    );
    if (options.pruneEmptyDirs) {
      await fs.rmdir(scopedDir).catch((error: unknown) => {
        if (
          !findErrorWithCode(error, "ENOENT") &&
          !findErrorWithCode(error, "ENOTEMPTY") &&
          !findErrorWithCode(error, "EEXIST")
        ) {
          throw error;
        }
      });
    }
  }
}

export async function writePlaybackTranscodeCache(params: {
  buffer: Buffer;
  fileName: string;
  maxBytes: number;
  tempPrefix: string;
}): Promise<string> {
  return await queuePlaybackCacheOperation(async () => {
    const relativePath = resolveMediaRelativePath(
      params.fileName,
      PLAYBACK_TRANSCODE_SUBDIR,
      "writePlaybackTranscodeCache",
    );
    const filePath = await openMediaStore(params.maxBytes).write(relativePath, params.buffer, {
      maxBytes: params.maxBytes,
      tempPrefix: params.tempPrefix,
      durable: false,
    });
    await prunePlaybackTranscodeCacheToSize();
    return filePath;
  });
}

export async function prunePlaybackTranscodeCache(): Promise<void> {
  await queuePlaybackCacheOperation(async () => {
    const cacheDir = resolveMediaScopedDir(
      PLAYBACK_TRANSCODE_SUBDIR,
      "prunePlaybackTranscodeCache",
    );
    await pruneMediaStore(
      {
        ttlMs: PLAYBACK_TRANSCODE_TTL_MS,
        recursive: true,
        pruneEmptyDirs: true,
      },
      cacheDir,
    );
    await prunePlaybackTranscodeCacheToSize();
  });
}

export async function pruneOutboundMedia(): Promise<void> {
  const context = captureOpenClawStateWorkerContext();
  const outboundDir = resolveMediaScopedDir(OUTBOUND_STAGING_SUBDIR, "pruneOutboundMedia");
  await pruneMediaStore(
    {
      ttlMs: OUTBOUND_STAGING_TTL_MS,
      recursive: true,
      pruneEmptyDirs: true,
    },
    outboundDir,
  );
  await pruneGeneratedHtmlProvenance(context);
}

export async function cleanOldMedia(ttlMs = DEFAULT_TTL_MS, options: CleanOldMediaOptions = {}) {
  const context = captureOpenClawStateWorkerContext();
  await pruneNonPlaybackMedia(ttlMs, options);
  await pruneGeneratedHtmlProvenance(context);
}

export type SavedMedia = {
  id: string;
  path: string;
  size: number;
  contentType?: string;
};

function buildSavedMediaId(params: {
  baseId: string;
  ext: string;
  originalFilename?: string;
}): string {
  if (!params.originalFilename) {
    return params.ext ? `${params.baseId}${params.ext}` : params.baseId;
  }

  const base = nameFromAnyPath(params.originalFilename);
  const sanitized = sanitizeFilename(base);
  return sanitized
    ? `${sanitized}---${params.baseId}${params.ext}`
    : `${params.baseId}${params.ext}`;
}

function safeOriginalFilenameExtension(originalFilename?: string): string | undefined {
  if (!originalFilename) {
    return undefined;
  }
  const ext = extnameFromAnyPath(originalFilename);
  return /^\.[a-z0-9]{1,16}$/i.test(ext) ? ext : undefined;
}

function extensionForAuthoritativeHeaderMime(contentType?: string): string | undefined {
  const mime = normalizeMimeType(contentType);
  if (!mime || mime === "application/octet-stream" || mime === "binary/octet-stream") {
    return undefined;
  }
  if (mime === "application/zip") {
    return undefined;
  }
  return extensionForMime(mime);
}

function isContainerMime(mime?: string): boolean {
  return (
    mime === "application/zip" ||
    mime === "application/octet-stream" ||
    (mime !== undefined && isZipContainerMime(mime))
  );
}

function isImageHeaderMime(contentType?: string): boolean {
  return normalizeMimeType(contentType)?.startsWith("image/") === true;
}

function resolveSavedMediaExtension(params: {
  detectedMime?: string;
  headerExt?: string;
  contentType?: string;
  originalFilename?: string;
  detectionFilePathHint?: string;
}): string {
  const trustedHeaderExt =
    params.headerExt &&
    isContainerMime(params.detectedMime) &&
    isImageHeaderMime(params.contentType)
      ? undefined
      : params.headerExt;
  return (
    trustedHeaderExt ??
    extensionForMime(params.detectedMime) ??
    safeOriginalFilenameExtension(params.originalFilename) ??
    getFileExtension(params.detectionFilePathHint) ??
    ""
  );
}

function toSaveMediaSourceError(
  err: FsSafeError,
  maxBytes = MEDIA_MAX_BYTES,
): SaveMediaSourceError {
  switch (err.code) {
    case "symlink":
      return new SaveMediaSourceError("invalid-path", "Media path must not be a symlink", {
        cause: err,
      });
    case "not-file":
      return new SaveMediaSourceError("not-file", "Media path is not a file", { cause: err });
    case "path-mismatch":
      return new SaveMediaSourceError("path-mismatch", "Media path changed during read", {
        cause: err,
      });
    case "too-large":
      return SaveMediaSourceError.tooLarge(maxBytes, { cause: err });
    case "not-found":
      return new SaveMediaSourceError("not-found", "Media path does not exist", { cause: err });
    case "outside-workspace":
      return new SaveMediaSourceError("invalid-path", "Media path is outside workspace root", {
        cause: err,
      });
    default:
      return new SaveMediaSourceError("invalid-path", "Media path is not safe to read", {
        cause: err,
      });
  }
}

export async function saveMediaSource(
  source: string,
  headers?: Record<string, string>,
  subdir = "",
  maxBytes = MEDIA_MAX_BYTES,
): Promise<SavedMedia> {
  const dir = resolveMediaScopedDir(subdir, "saveMediaSource");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (hasHttpUrlPrefix(source)) {
    const { saveRemoteMediaForStore } = await import("./store.remote.runtime.js");
    return await saveRemoteMediaForStore({
      source,
      headers,
      subdir,
      maxBytes,
    });
  }
  try {
    const { openLocalMediaFile } = await import("./local-media-access.js");
    await using opened = await openLocalMediaFile(source, "any", { maxBytes });
    return await saveMediaFile(opened, subdir, maxBytes);
  } catch (err) {
    if (err instanceof FsSafeError) {
      throw toSaveMediaSourceError(err, maxBytes);
    }
    throw err;
  }
}

export async function saveMediaFile(
  opened: OpenResult,
  subdir: string,
  maxBytes: number,
  originalFilename?: string,
  prefix?: Buffer,
): Promise<SavedMedia> {
  if (opened.stat.size > maxBytes) {
    throw SaveMediaSourceError.tooLarge(maxBytes);
  }
  const stream = opened.handle.createReadStream({
    autoClose: false,
    start: prefix?.byteLength ?? 0,
  });
  const source = (async function* () {
    if (prefix) {
      yield prefix;
    }
    yield* stream;
  })();
  try {
    return await saveMediaStream(
      source,
      undefined,
      subdir,
      maxBytes,
      originalFilename,
      opened.realPath,
      { durable: true },
    );
  } finally {
    stream.destroy();
  }
}

export async function saveMediaBuffer(
  buffer: Buffer,
  contentType?: string,
  subdir = "inbound",
  maxBytes = MEDIA_MAX_BYTES,
  originalFilename?: string,
  detectionFilePathHint?: string,
  options?: { assertCommitAllowed?: () => void },
): Promise<SavedMedia> {
  options?.assertCommitAllowed?.();
  if (buffer.byteLength > maxBytes) {
    throw SaveMediaSourceError.tooLarge(maxBytes);
  }
  const dir = resolveMediaScopedDir(subdir, "saveMediaBuffer");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const uuid = crypto.randomUUID();
  const headerExt = extensionForAuthoritativeHeaderMime(contentType);
  const mime = await detectMime({
    buffer,
    headerMime: contentType,
    filePath: originalFilename ?? detectionFilePathHint,
  });
  const ext = resolveSavedMediaExtension({
    detectedMime: mime,
    headerExt,
    contentType,
    originalFilename,
    detectionFilePathHint,
  });
  const id = buildSavedMediaId({ baseId: uuid, ext, originalFilename });
  const assertCommitAllowed = options?.assertCommitAllowed;
  assertCommitAllowed?.();
  const readScope = captureChannelReadScope();
  readScope?.assertCurrent();
  const relativePath = resolveMediaRelativePath(id, subdir, "writeSavedMediaBuffer");
  if (readScope || (assertCommitAllowed && buffer.byteLength > DEFAULT_WORKER_PENDING_BYTES)) {
    const { writeReadScopeMediaBuffer } = await import("./store.read-scope.js");
    await writeReadScopeMediaBuffer({
      dir,
      id,
      bytes: buffer,
      scope: readScope,
      assertCommitAllowed,
    }).catch(rethrowMediaWriteError);
  } else if (assertCommitAllowed) {
    const authority = createWorkerMutationAuthority(AsyncLocalStorage.bind(assertCommitAllowed));
    try {
      const command = {
        type: "publish-guarded-media-buffer" as const,
        dir,
        id,
        bytes: buffer.byteLength === buffer.buffer.byteLength ? buffer : Uint8Array.from(buffer),
        decision: authority.buffer,
        nativeMode: getFsSafeNativeConfig().mode,
      };
      for (;;) {
        try {
          const reply = await runFsSafeFilesystemTask(command, {
            inputBytes: buffer.byteLength,
            onNotification: authority.onNotification,
          });
          assertFsSafeFilesystemSuccess(reply);
          break;
        } catch (error) {
          if (!(error instanceof WorkerTaskError) || !error.capacityAvailable) {
            throw error;
          }
          await error.capacityAvailable;
          assertCommitAllowed();
        }
      }
    } catch (error) {
      authority.throwIfRefused();
      rethrowMediaWriteError(error);
    } finally {
      authority.dispose();
    }
  } else {
    await openMediaStore(buffer.byteLength)
      .write(relativePath, buffer, { tempPrefix: `.${id}` })
      .catch(rethrowMediaWriteError);
  }
  return { id, path: path.join(dir, id), size: buffer.byteLength, contentType: mime };
}

export async function saveMediaStream(
  stream: AsyncIterable<unknown>,
  contentType?: string,
  subdir = "inbound",
  maxBytes = MEDIA_MAX_BYTES,
  originalFilename?: string,
  detectionFilePathHint?: string,
  options?: { assertCommitAllowed?: () => void; durable?: boolean },
): Promise<SavedMedia> {
  const source = stream[Symbol.asyncIterator]();
  const first = source.next();
  first.catch(() => undefined);
  try {
    return await writeMediaStream(
      source,
      first,
      contentType,
      subdir,
      maxBytes,
      originalFilename,
      detectionFilePathHint,
      options,
    );
  } catch (error) {
    void source.return?.().catch(() => undefined);
    throw error;
  }
}

async function writeMediaStream(
  source: AsyncIterator<unknown>,
  first: Promise<IteratorResult<unknown>>,
  contentType: string | undefined,
  subdir: string,
  maxBytes: number,
  originalFilename: string | undefined,
  detectionFilePathHint: string | undefined,
  options: { assertCommitAllowed?: () => void; durable?: boolean } | undefined,
): Promise<SavedMedia> {
  options?.assertCommitAllowed?.();
  const readScope = captureChannelReadScope();
  readScope?.assertCurrent();
  const dir = resolveMediaScopedDir(subdir, "saveMediaStream");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const baseId = crypto.randomUUID();
  const headerExt = extensionForAuthoritativeHeaderMime(contentType);
  const write = async (handle: FileHandle): Promise<Omit<SavedMedia, "path">> => {
    readScope?.assertCurrent();
    options?.assertCommitAllowed?.();
    const sniffBuffer = Buffer.allocUnsafe(16384);
    let sniffLen = 0;
    let size = 0;
    for (let step = await first; !step.done; step = await source.next()) {
      const chunk = step.value;
      readScope?.assertCurrent();
      options?.assertCommitAllowed?.();
      const chunkBuffer = Buffer.isBuffer(chunk)
        ? chunk
        : typeof chunk === "string"
          ? Buffer.from(chunk)
          : chunk instanceof ArrayBuffer
            ? Buffer.from(chunk)
            : ArrayBuffer.isView(chunk)
              ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
              : undefined;
      if (!chunkBuffer) {
        throw new TypeError(`Unsupported media stream chunk: ${typeof chunk}`);
      }
      if (chunkBuffer.byteLength === 0) {
        continue;
      }
      size += chunkBuffer.byteLength;
      if (size > maxBytes) {
        throw SaveMediaSourceError.tooLarge(maxBytes);
      }
      if (sniffLen < sniffBuffer.length) {
        sniffLen += chunkBuffer.copy(sniffBuffer, sniffLen);
      }
      await handle.writeFile(chunkBuffer);
    }
    readScope?.assertCurrent();
    options?.assertCommitAllowed?.();
    const mime = await detectMime({
      buffer: sniffBuffer.subarray(0, sniffLen),
      headerMime: contentType,
      filePath: originalFilename ?? detectionFilePathHint,
    });
    const ext = resolveSavedMediaExtension({
      detectedMime: mime,
      headerExt,
      contentType,
      originalFilename,
      detectionFilePathHint,
    });
    const id = buildSavedMediaId({ baseId, ext, originalFilename });
    return { id, size, contentType: mime };
  };
  let result: Omit<SavedMedia, "path">;
  if (readScope || options?.assertCommitAllowed) {
    const { writeReadScopeMedia } = await import("./store.read-scope.js");
    result = await writeReadScopeMedia({
      dir,
      tempPrefix: `.${baseId}`,
      scope: readScope,
      assertCommitAllowed: options?.assertCommitAllowed,
      durable: options?.durable,
      write,
    }).catch(rethrowMediaWriteError);
  } else {
    const saved = await writeSiblingTempFile({
      dir,
      mode: MEDIA_FILE_MODE,
      syncTempFile: options?.durable,
      syncParentDir: options?.durable,
      tempPrefix: `.${baseId}`,
      writeTemp: async (tempPath) => {
        const handle = await fs.open(tempPath, "wx", MEDIA_FILE_MODE);
        try {
          return await write(handle);
        } finally {
          await handle.close().catch(() => undefined);
        }
      },
      resolveFinalPath: (resultLocal) => path.join(dir, resultLocal.id),
    }).catch(rethrowMediaWriteError);
    result = saved.result;
  }
  return {
    id: result.id,
    path: path.join(dir, result.id),
    size: result.size,
    contentType: result.contentType,
  };
}

export async function resolveMediaBufferPath(id: string, subdir = "inbound"): Promise<string> {
  return await resolveStoredMediaPath(id, subdir, "mask");
}

export function resolveInboundMediaReferencePath(id: string): Promise<string> {
  return resolveStoredMediaPath(id, "inbound", "preserve");
}

async function resolveStoredMediaPath(
  id: string,
  subdir: string,
  onHardlink: "mask" | "preserve",
): Promise<string> {
  const relativePath = resolveMediaRelativePath(id, subdir, "resolveMediaBufferPath");
  await using opened = await openMediaStore()
    .open(relativePath)
    .catch((error: unknown) => {
      if (onHardlink === "preserve" && error instanceof FsSafeError && error.code === "hardlink") {
        throw new FsSafeError("hardlink", MEDIA_HARDLINK_MESSAGE, { cause: error });
      }
      return null;
    });
  if (!opened?.stat.isFile()) {
    throw new Error(
      `resolveMediaBufferPath: media ID does not resolve to a file: ${JSON.stringify(id)}`,
    );
  }
  return opened.realPath;
}

type ReadMediaBufferResult = {
  id: string;
  path: string;
  buffer: Buffer;
  size: number;
};

export async function readMediaBuffer(
  id: string,
  subdir = "inbound",
  maxBytes = MEDIA_MAX_BYTES,
): Promise<ReadMediaBufferResult> {
  const relativePath = resolveMediaRelativePath(id, subdir, "readMediaBuffer");
  await using opened = await openMediaStore(maxBytes)
    .open(relativePath)
    .catch(() => null);
  if (!opened?.stat.isFile()) {
    throw new Error(`readMediaBuffer: media ID does not resolve to a file: ${JSON.stringify(id)}`);
  }
  if (opened.stat.size > maxBytes) {
    throw new FsSafeError(
      "too-large",
      `readMediaBuffer: media ID ${JSON.stringify(id)} is ${opened.stat.size} bytes; maximum is ${maxBytes} bytes`,
    );
  }
  const buffer = await readFileHandleBounded(opened.handle, maxBytes);
  return { id, path: opened.realPath, buffer, size: buffer.byteLength };
}

export async function deleteMediaBuffer(id: string, subdir = "inbound"): Promise<void> {
  const relativePath = resolveMediaRelativePath(id, subdir, "deleteMediaBuffer");
  await runFsSafeStoreOperation({
    type: "remove-store-file",
    rootDir: getMediaDir(),
    relativePath,
  });
  if (subdir === "inbound") {
    await deleteInboundImageDerivatives(id);
  }
}
