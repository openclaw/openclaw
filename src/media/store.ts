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
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { pruneGeneratedHtmlProvenance } from "./generated-html-provenance.js";
import {
  isInboundOriginalDirectory,
  withInboundOriginalMutation,
} from "./inbound-original-custody.js";
import { getMediaDir } from "./store-path.js";
import { deleteInboundImageDerivatives } from "./store.image-derivatives.js";
import { MEDIA_FILE_MODE, SaveMediaSourceError } from "./store.shared.js";

// Keep the public media-runtime SDK export on its existing store path.
export { getMediaDir } from "./store-path.js";

/** Default per-file media-store byte cap used by store and plugin SDK callers. */
export const MEDIA_MAX_BYTES = 5 * 1024 * 1024;
export const PLAYBACK_TRANSCODE_SUBDIR = "playback-transcode";

// The outgoing tree is owned by the SQLite managed-media reaper: originals
// there are referenced by durable chat-history records, and the legacy
// records/*.json files are the pre-SQLite migration barrier. An mtime-only
// sweep would delete both out from under that reaper.
const MANAGED_OUTGOING_SUBDIR = "outgoing";
const OUTBOUND_STAGING_SUBDIR = "outbound";
// Match delivery-queue orphan grace: staged files get a full day to reach
// every direct, streamed, fan-out, or queue-owned delivery path.
const OUTBOUND_STAGING_TTL_MS = 24 * 60 * 60_000;
/** Fixed disk budget for cached playback renditions; oldest outputs are evicted first. */
const PLAYBACK_TRANSCODE_MAX_CACHE_BYTES = 512 * 1024 * 1024;
/** Playback renditions outlive transient media but are still retired after one week. */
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

/**
 * Sanitize a filename for cross-platform safety.
 * Removes chars unsafe on Windows/SharePoint/all platforms.
 * Keeps: alphanumeric, dots, hyphens, underscores, Unicode letters/numbers.
 */
function sanitizeFilename(name: string): string {
  // Store keys require NFC; source filesystem paths keep their original spelling.
  // The nonempty fallback collapses to an empty prefix below for UUID-only keys.
  const base = sanitizeUntrustedFileName(name, "_").normalize("NFC");
  const sanitized = base.replace(/[^\p{L}\p{N}._-]+/gu, "_");
  return truncateUtf16Safe(sanitized.replace(/_+/g, "_").replace(/^_|_$/g, ""), 60);
}

/** Restores the caller-facing filename from media-store paths with embedded UUID suffixes. */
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

/** Creates the configured media-store root with private directory permissions. */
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
    const recursive = options.recursive === true;
    const prune = async () => {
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
          // Missing or still-populated directories need no further cleanup.
          if (
            !findErrorWithCode(error, "ENOENT") &&
            !findErrorWithCode(error, "ENOTEMPTY") &&
            !findErrorWithCode(error, "EEXIST")
          ) {
            throw error;
          }
        });
      }
    };
    if (await isInboundOriginalDirectory(mediaDir, scopedDir)) {
      await withInboundOriginalMutation(mediaDir, prune);
    } else {
      await prune();
    }
  }
}

/** Serializes cache publication with quota enforcement and propagates failures to the writer. */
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

/** Prunes stale delivery staging without touching inbound replay or SQLite-owned outgoing media. */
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
  // Trust metadata must not outlive the staged file that it authorizes.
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

/** Saves a local path or HTTP(S) source into the media store after MIME/size validation. */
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

/** Copies a validated native descriptor into managed storage with bounded memory. */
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
  // Stream the admitted descriptor, not its pathname: swapping the path cannot
  // redirect the copy after access validation. The caller owns descriptor disposal.
  const stream = opened.handle.createReadStream({
    autoClose: false,
    start: prefix?.byteLength ?? 0,
  });
  const source = (async function* () {
    // Persist the inspected header even if the source changes after MIME validation.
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

/** Saves an in-memory media buffer under a UUID-backed media ID. */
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
  const inboundMediaRoot = (await isInboundOriginalDirectory(getMediaDir(), dir))
    ? getMediaDir()
    : undefined;
  if (
    readScope ||
    (inboundMediaRoot && !assertCommitAllowed) ||
    (assertCommitAllowed && buffer.byteLength > DEFAULT_WORKER_PENDING_BYTES)
  ) {
    const { writeReadScopeMediaBuffer } = await import("./store.read-scope.js");
    await writeReadScopeMediaBuffer({
      dir,
      id,
      bytes: buffer,
      scope: readScope,
      assertCommitAllowed,
      inboundMediaRoot,
    }).catch(rethrowMediaWriteError);
  } else if (assertCommitAllowed) {
    const authority = createWorkerMutationAuthority(AsyncLocalStorage.bind(assertCommitAllowed));
    try {
      const command = {
        type: "publish-guarded-media-buffer" as const,
        inboundMediaRoot,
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

/** Streams media into a sibling temp file before atomically publishing the final media ID. */
export async function saveMediaStream(
  stream: AsyncIterable<unknown>,
  contentType?: string,
  subdir = "inbound",
  maxBytes = MEDIA_MAX_BYTES,
  originalFilename?: string,
  detectionFilePathHint?: string,
  options?: { assertCommitAllowed?: () => void; durable?: boolean },
): Promise<SavedMedia> {
  // Pull from entry: a hot source (a decrypt stream, for example) can fail while the temp file is
  // still being prepared, and that failure must reject this save instead of escaping uncaught.
  const source = stream[Symbol.asyncIterator]();
  const first = source.next();
  // The read loop awaits this pull; until then, keep an early failure from going unhandled.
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
    // Close the source as for-await does on an abrupt exit, including failures before reading.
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
        // The next pull may reuse the chunk; retain only the prefix we own.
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
  const inboundMediaRoot = (await isInboundOriginalDirectory(getMediaDir(), dir))
    ? getMediaDir()
    : undefined;
  let result: Omit<SavedMedia, "path">;
  if (readScope || options?.assertCommitAllowed || inboundMediaRoot) {
    const { writeReadScopeMedia } = await import("./store.read-scope.js");
    result = await writeReadScopeMedia({
      dir,
      tempPrefix: `.${baseId}`,
      scope: readScope,
      assertCommitAllowed: options?.assertCommitAllowed,
      durable: options?.durable,
      inboundMediaRoot,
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

/**
 * Returns a validated store path for channels that require local attachments.
 * Prefer readMediaBuffer when the caller needs bytes bound to the opened file.
 */
export async function resolveMediaBufferPath(id: string, subdir = "inbound"): Promise<string> {
  const relativePath = resolveMediaRelativePath(id, subdir, "resolveMediaBufferPath");
  await using opened = await openMediaStore()
    .open(relativePath)
    .catch(() => null);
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

/** Reads a stored media ID with the same path guards and byte limit used by writers. */
export async function readMediaBuffer(
  id: string,
  subdir = "inbound",
  maxBytes = MEDIA_MAX_BYTES,
  options?: { env?: NodeJS.ProcessEnv },
): Promise<ReadMediaBufferResult> {
  const relativePath = resolveMediaRelativePath(id, subdir, "readMediaBuffer");
  await using opened = await openMediaStore(maxBytes, getMediaDir(options?.env))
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

/**
 * Deletes a stored attachment and its image derivatives through the pinned media root.
 * Errors propagate so the caller owns best-effort cleanup policy.
 */
export async function deleteMediaBuffer(id: string, subdir = "inbound"): Promise<void> {
  const relativePath = resolveMediaRelativePath(id, subdir, "deleteMediaBuffer");
  const mediaRoot = getMediaDir();
  const remove = async () =>
    await runFsSafeStoreOperation({
      type: "remove-store-file",
      rootDir: mediaRoot,
      relativePath,
    });
  const directory = resolveMediaScopedDir(subdir, "deleteMediaBuffer");
  if (await isInboundOriginalDirectory(mediaRoot, directory)) {
    await withInboundOriginalMutation(mediaRoot, remove);
  } else {
    await remove();
  }
  if (subdir === "inbound") {
    await deleteInboundImageDerivatives(id);
  }
}
