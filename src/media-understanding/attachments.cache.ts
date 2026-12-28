import { realpathSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { readFileHandleBounded } from "@openclaw/fs-safe/advanced";
import {
  classifyAttachmentBytes,
  type AttachmentClassification,
} from "@openclaw/media-core/attachment-classify";
import {
  isInboundPathAllowed,
  mergeInboundPathRoots,
} from "@openclaw/media-core/inbound-path-policy";
import { MediaUnderstandingSkipError } from "../../packages/media-understanding-common/src/errors.js";
import { resolveStateDir } from "../config/paths.js";
import { logVerbose, shouldLogVerbose } from "../globals.js";
import { isAbortError, racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { hasErrnoCode } from "../infra/errno.js";
import { FsSafeError, openLocalFileSafely, type OpenResult } from "../infra/fs-safe.js";
import type { SsrFPolicy } from "../infra/net/ssrf.js";
import { buildRandomTempFilePath } from "../infra/temp-download.js";
import { logWarn } from "../logger.js";
import {
  readRemoteMediaBufferWithHeaders,
  type MediaFetchRetryOptions,
  MediaFetchError,
} from "../media/fetch.js";
import { getSessionSafeDefaultMediaLocalRoots } from "../media/local-roots.js";
import {
  classifyMediaReferenceSource,
  normalizeMediaReferenceSource,
  resolveInboundMediaReference,
} from "../media/media-reference.js";
import { normalizeAttachmentPath } from "./attachments.normalize.js";
import type { MediaAttachment } from "./types.js";

type MediaBufferResult = {
  buffer: Buffer;
  classification: AttachmentClassification;
  mime?: string;
  fileName: string;
  size: number;
  localPath?: string;
};

const REMOTE_MEDIA_FETCH_RETRY: MediaFetchRetryOptions = {
  attempts: 3,
  minDelayMs: 500,
  maxDelayMs: 3_000,
  jitter: 0.2,
};

type AttachmentCacheEntry = {
  attachment: MediaAttachment;
  resolvedPath?: string;
  statSize?: number;
  bufferResult?: MediaBufferResult;
  tempPath?: string;
  localResolutionAttempted?: boolean;
  storeAliasAttempted?: boolean;
  lastLocalError?: MediaUnderstandingSkipError;
};

export function maxBytesError(params: { attachmentIndex: number; maxBytes: number }) {
  return new MediaUnderstandingSkipError(
    "maxBytes",
    `Attachment ${params.attachmentIndex + 1} exceeds the size limit of ${params.maxBytes} bytes.`,
  );
}

function localFileSkipError(index: number, error: FsSafeError): MediaUnderstandingSkipError {
  const label = `Attachment ${index + 1}`;
  if (error.code === "not-found") {
    return new MediaUnderstandingSkipError(
      "empty",
      `The file for attachment ${index + 1} does not exist.`,
    );
  }
  if (error.code === "not-file") {
    return new MediaUnderstandingSkipError("empty", `${label} path is not a regular file.`);
  }
  return new MediaUnderstandingSkipError("blocked", `${label} path is outside allowed roots.`);
}

let defaultLocalPathRoots: readonly string[] | undefined;

function inboundStoreRef(url: string | undefined): string | undefined {
  const value = normalizeMediaReferenceSource(url ?? "");
  return value && classifyMediaReferenceSource(value).isMediaStoreUrl ? value : undefined;
}

function remoteFetchUrl(url: string | undefined): string | undefined {
  const value = normalizeMediaReferenceSource(url ?? "");
  return value && classifyMediaReferenceSource(value).isHttpUrl ? value : undefined;
}

function concreteMime(mime: string | undefined): string | undefined {
  const normalized = mime?.trim();
  if (!normalized || normalized.endsWith("/*") || normalized === "application/octet-stream") {
    return undefined;
  }
  return normalized;
}

function getDefaultLocalPathRoots(): readonly string[] {
  defaultLocalPathRoots ??= mergeInboundPathRoots(getSessionSafeDefaultMediaLocalRoots());
  return defaultLocalPathRoots;
}

function resolveUsableLocalCandidate(
  candidate: string,
  roots: readonly string[],
): string | undefined {
  try {
    const realPath = realpathSync(candidate);
    const canonicalRoots = roots.map((root) => {
      if (root.includes("*")) {
        return root;
      }
      try {
        return realpathSync(root);
      } catch {
        return root;
      }
    });
    return statSync(realPath).isFile() &&
      isInboundPathAllowed({ filePath: realPath, roots: canonicalRoots })
      ? candidate
      : undefined;
  } catch {
    return undefined;
  }
}

export type MediaAttachmentCacheOptions = {
  localPathRoots?: readonly string[];
  includeDefaultLocalPathRoots?: boolean;
  ssrfPolicy?: SsrFPolicy;
  workspaceDir?: string;
};

export class MediaAttachmentCache {
  private readonly entries = new Map<number, AttachmentCacheEntry>();
  private readonly stagedPaths = new Set<string>();
  private readonly localPathRoots: readonly string[];
  private readonly ssrfPolicy: SsrFPolicy | undefined;
  private readonly fallbackWorkspaceDir?: string;
  private canonicalLocalPathRoots?: Promise<readonly string[]>;

  constructor(attachments: MediaAttachment[], options?: MediaAttachmentCacheOptions) {
    this.ssrfPolicy = options?.ssrfPolicy;
    this.localPathRoots =
      options?.includeDefaultLocalPathRoots === false
        ? mergeInboundPathRoots(options.localPathRoots)
        : mergeInboundPathRoots(options?.localPathRoots, getDefaultLocalPathRoots());
    this.fallbackWorkspaceDir = options?.workspaceDir;
    for (const attachment of attachments) {
      this.entries.set(attachment.index, { attachment });
    }
  }

  async getBuffer(params: {
    attachmentIndex: number;
    maxBytes: number;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<MediaBufferResult> {
    const entry = await this.ensureEntry(params.attachmentIndex);
    params.signal?.throwIfAborted();
    const url = remoteFetchUrl(entry.attachment.url);
    if (entry.bufferResult) {
      if (entry.bufferResult.size > params.maxBytes) {
        throw maxBytesError(params);
      }
      return entry.bufferResult;
    }

    // Closing a FileHandle waits for pending reads. Let the read owner settle
    // and close it once, without making a cancelled caller wait for disk I/O.
    const local = await this.withLocalFile(entry, () =>
      racePromiseWithAbortSignal(
        () => this.readEntryLocalBuffer(entry, params),
        params.signal,
        (signal) => signal.reason,
      ),
    );
    params.signal?.throwIfAborted();
    if (local) {
      return local;
    }

    if (!url) {
      throw (
        entry.lastLocalError ??
        new MediaUnderstandingSkipError(
          "empty",
          `Attachment ${params.attachmentIndex + 1} has no path or URL.`,
        )
      );
    }

    try {
      const fetched = await readRemoteMediaBufferWithHeaders({
        url,
        timeoutMs: params.timeoutMs,
        maxBytes: params.maxBytes,
        ssrfPolicy: this.ssrfPolicy,
        retry: REMOTE_MEDIA_FETCH_RETRY,
        ...(params.signal ? { requestInit: { signal: params.signal } } : {}),
      });
      const classification = await classifyAttachmentBytes({
        buffer: fetched.buffer,
        name: fetched.fileName ?? url,
        declaredMime: concreteMime(entry.attachment.mime),
        additionalMimeHints: [fetched.contentType, fetched.headerContentType],
      });
      params.signal?.throwIfAborted();
      entry.bufferResult = {
        buffer: fetched.buffer,
        classification,
        mime: classification.mime,
        fileName: fetched.fileName ?? `media-${params.attachmentIndex + 1}`,
        size: fetched.buffer.length,
      };
      return entry.bufferResult;
    } catch (err) {
      params.signal?.throwIfAborted();
      if (err instanceof MediaFetchError && err.code === "max_bytes") {
        throw maxBytesError(params);
      }
      if (isAbortError(err)) {
        throw new MediaUnderstandingSkipError(
          "timeout",
          `Attachment ${params.attachmentIndex + 1} timed out while fetching.`,
        );
      }
      throw err;
    }
  }

  private async readEntryLocalBuffer(
    entry: AttachmentCacheEntry,
    params: { attachmentIndex: number; maxBytes: number; signal?: AbortSignal },
  ): Promise<MediaBufferResult | undefined> {
    let opened = await this.prepareLocalFile(entry);
    let buffer: Buffer;
    try {
      if (!entry.resolvedPath) {
        return undefined;
      }
      if (entry.statSize !== undefined && entry.statSize > params.maxBytes) {
        throw maxBytesError(params);
      }
      opened ??= await openLocalFileSafely({ filePath: entry.resolvedPath });
      if (opened.stat.size > params.maxBytes) {
        throw maxBytesError(params);
      }
      const canonicalRoots = await this.getCanonicalLocalPathRoots();
      if (!isInboundPathAllowed({ filePath: opened.realPath, roots: canonicalRoots })) {
        throw new MediaUnderstandingSkipError(
          "blocked",
          `Attachment ${params.attachmentIndex + 1} path is outside allowed roots.`,
        );
      }
      params.signal?.throwIfAborted();
      buffer = await readFileHandleBounded(opened.handle, params.maxBytes);
      params.signal?.throwIfAborted();
    } catch (err) {
      params.signal?.throwIfAborted();
      if (err instanceof FsSafeError) {
        if (err.code === "too-large") {
          throw maxBytesError(params);
        }
        throw localFileSkipError(params.attachmentIndex, err);
      }
      throw err;
    } finally {
      await opened?.handle.close().catch(() => {});
    }
    const filePath = opened.realPath;
    entry.resolvedPath = filePath;
    const classification = await classifyAttachmentBytes({
      buffer,
      name: filePath,
      declaredMime: concreteMime(entry.attachment.mime),
    });
    params.signal?.throwIfAborted();
    entry.bufferResult = {
      buffer,
      classification,
      mime: classification.mime,
      fileName: path.basename(filePath) || `media-${params.attachmentIndex + 1}`,
      size: buffer.length,
      localPath: filePath,
    };
    return entry.bufferResult;
  }

  private async withLocalFile<T>(
    entry: AttachmentCacheEntry,
    read: () => Promise<T | undefined>,
  ): Promise<T | undefined> {
    do {
      if (!entry.resolvedPath) {
        continue;
      }
      try {
        const result = await read();
        if (result !== undefined) {
          return result;
        }
      } catch (err) {
        if (
          !(err instanceof MediaUnderstandingSkipError) ||
          (err.reason !== "blocked" && err.reason !== "empty")
        ) {
          throw err;
        }
        entry.lastLocalError = err;
      }
    } while (await this.activateStoreAlias(entry));
    return undefined;
  }

  private async activateStoreAlias(entry: AttachmentCacheEntry): Promise<boolean> {
    if (entry.storeAliasAttempted) {
      return false;
    }
    entry.storeAliasAttempted = true;
    const storeRef = inboundStoreRef(entry.attachment.url);
    if (!storeRef) {
      return false;
    }
    const inboundReference = await resolveInboundMediaReference(storeRef).catch(() => null);
    if (!inboundReference || inboundReference.physicalPath === entry.resolvedPath) {
      return false;
    }
    entry.resolvedPath = inboundReference.physicalPath;
    entry.statSize = undefined;
    return true;
  }

  async getPath(params: Parameters<MediaAttachmentCache["getBuffer"]>[0]): Promise<string> {
    const entry = await this.ensureEntry(params.attachmentIndex);
    params.signal?.throwIfAborted();
    const local = await this.withLocalFile(entry, async () => {
      await (await this.prepareLocalFile(entry))?.handle.close().catch(() => {});
      const size = entry.statSize;
      if (entry.resolvedPath) {
        if (size !== undefined && size > params.maxBytes) {
          throw maxBytesError(params);
        }
        return entry.resolvedPath;
      }
      return undefined;
    });
    params.signal?.throwIfAborted();
    if (local) {
      return local;
    }

    if (entry.tempPath) {
      if (entry.bufferResult && entry.bufferResult.size > params.maxBytes) {
        throw maxBytesError(params);
      }
      return entry.tempPath;
    }

    const bufferResult = await this.getBuffer(params);
    const extension = path.extname(bufferResult.fileName || "") || "";
    const tmpPath = buildRandomTempFilePath({
      prefix: "openclaw-media",
      extension,
    });
    this.stagedPaths.add(tmpPath);
    await fs
      .writeFile(tmpPath, bufferResult.buffer, { signal: params.signal })
      .catch(async (error: unknown) => {
        await this.removeStagedPath(tmpPath);
        throw error;
      });
    entry.tempPath = tmpPath;
    return tmpPath;
  }

  async cleanup(): Promise<void> {
    const paths = [...this.stagedPaths];
    for (const entry of this.entries.values()) {
      entry.tempPath = undefined;
    }
    await Promise.all(paths.map((tmpPath) => this.removeStagedPath(tmpPath)));
  }

  private async removeStagedPath(tmpPath: string): Promise<void> {
    try {
      await fs.unlink(tmpPath);
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT")) {
        logWarn(
          `media-understanding: could not remove staged attachment ${tmpPath}; remove it manually if it remains: ${String(error)}`,
        );
        return;
      }
    }
    this.stagedPaths.delete(tmpPath);
  }

  releaseBuffer(attachmentIndex: number): void {
    const entry = this.entries.get(attachmentIndex);
    if (entry) {
      entry.bufferResult = undefined;
    }
  }

  private async ensureEntry(attachmentIndex: number): Promise<AttachmentCacheEntry> {
    const entry: AttachmentCacheEntry = this.entries.get(attachmentIndex) ?? {
      attachment: { index: attachmentIndex },
    };
    if (!entry.localResolutionAttempted) {
      entry.resolvedPath = await this.resolveLocalPath(entry.attachment);
      entry.localResolutionAttempted = true;
    }
    this.entries.set(attachmentIndex, entry);
    return entry;
  }

  private async resolveLocalPath(attachment: MediaAttachment): Promise<string | undefined> {
    const rawPath = normalizeAttachmentPath(attachment.path);
    if (!rawPath) {
      return undefined;
    }
    const inboundReference = await resolveInboundMediaReference(rawPath).catch(() => null);
    if (inboundReference) {
      return inboundReference.physicalPath;
    }
    const workspaceDir = attachment.workspaceDir ?? this.fallbackWorkspaceDir;
    if (workspaceDir) {
      return path.resolve(workspaceDir, rawPath);
    }
    if (!path.isAbsolute(rawPath)) {
      const cwdCandidate = path.resolve(rawPath);
      const usableCwdCandidate = resolveUsableLocalCandidate(cwdCandidate, this.localPathRoots);
      if (usableCwdCandidate) {
        return usableCwdCandidate;
      }
      const stateCandidate = path.resolve(resolveStateDir(), rawPath);
      const usableStateCandidate = resolveUsableLocalCandidate(stateCandidate, this.localPathRoots);
      if (usableStateCandidate) {
        return usableStateCandidate;
      }
    }
    return path.resolve(rawPath);
  }

  private async prepareLocalFile(entry: AttachmentCacheEntry): Promise<OpenResult | undefined> {
    if (!entry.resolvedPath) {
      return undefined;
    }
    if (!isInboundPathAllowed({ filePath: entry.resolvedPath, roots: this.localPathRoots })) {
      const canonicalRoots = await this.getCanonicalLocalPathRoots();
      const candidatePath = entry.resolvedPath;
      const canonicalPath = await fs.realpath(candidatePath).catch(() => candidatePath);
      if (!isInboundPathAllowed({ filePath: canonicalPath, roots: canonicalRoots })) {
        entry.resolvedPath = undefined;
        if (shouldLogVerbose()) {
          logVerbose(
            `Blocked attachment path outside allowed roots: ${entry.attachment.path ?? entry.attachment.url ?? "(unknown)"}`,
          );
        }
        throw new MediaUnderstandingSkipError(
          "blocked",
          `Attachment ${entry.attachment.index + 1} path is outside allowed roots.`,
        );
      }
    }
    if (entry.statSize !== undefined) {
      return undefined;
    }
    let opened: OpenResult | undefined;
    try {
      opened = await openLocalFileSafely({ filePath: entry.resolvedPath });
      const canonicalRoots = await this.getCanonicalLocalPathRoots();
      if (!isInboundPathAllowed({ filePath: opened.realPath, roots: canonicalRoots })) {
        entry.resolvedPath = undefined;
        if (shouldLogVerbose()) {
          logVerbose(
            `Blocked canonicalized attachment path outside allowed roots: ${opened.realPath}`,
          );
        }
        throw new MediaUnderstandingSkipError(
          "blocked",
          `Attachment ${entry.attachment.index + 1} path is outside allowed roots.`,
        );
      }
      entry.resolvedPath = opened.realPath;
      entry.statSize = opened.stat.size;
      return opened;
    } catch (err) {
      await opened?.handle.close().catch(() => {});
      if (err instanceof MediaUnderstandingSkipError) {
        throw err;
      }
      if (err instanceof FsSafeError) {
        entry.resolvedPath = undefined;
        throw localFileSkipError(entry.attachment.index, err);
      }
      throw new MediaUnderstandingSkipError(
        "blocked",
        `Attachment ${entry.attachment.index + 1} could not be canonicalized.`,
      );
    }
  }

  private async getCanonicalLocalPathRoots(): Promise<readonly string[]> {
    return await (this.canonicalLocalPathRoots ??= (async () =>
      mergeInboundPathRoots(
        this.localPathRoots,
        await Promise.all(
          this.localPathRoots.map(async (root) => {
            if (root.includes("*")) {
              return root;
            }
            return await fs.realpath(root).catch(() => root);
          }),
        ),
      ))());
  }
}
