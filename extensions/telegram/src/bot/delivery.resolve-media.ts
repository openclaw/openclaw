import path from "node:path";
import { GrammyError } from "grammy";
import { root as fsRoot } from "openclaw/plugin-sdk/file-access-runtime";
import {
  MediaFetchError,
  saveMediaBuffer,
  saveRemoteMedia,
} from "openclaw/plugin-sdk/media-runtime";
import { retryAsync } from "openclaw/plugin-sdk/retry-runtime";
import { logVerbose, sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import { formatErrorMessage } from "openclaw/plugin-sdk/ssrf-runtime";
import { isTelegramCloudApiRoot } from "../api-root.js";
import {
  TELEGRAM_BOT_API_FILE_DOWNLOAD_LIMIT_MB,
  TelegramBotApiFileTooLargeError,
} from "../bot-handlers.media.js";
import {
  isTelegramDownloadConnectionReset,
  resolveTelegramApiBase,
  shouldRetryTelegramTransportFallback,
  type TelegramTransport,
} from "../fetch.js";
import type { TelegramResolvedMedia } from "../message-cache-persistence.js";
import { isRetryableTelegramApiError, readTelegramRetryAfterMs } from "../network-errors.js";
import { cacheSticker, getCachedSticker } from "../sticker-cache.js";
import { resolveTelegramPrimaryMedia } from "./helpers.js";
import type { TelegramContext } from "./types.js";

const FILE_TOO_BIG_RE = /file is too big/i;
const TELEGRAM_GET_FILE_RETRY_ATTEMPTS = 3;

type TelegramMediaContext = Pick<TelegramContext, "getFile" | "me"> & {
  message: NonNullable<Parameters<typeof resolveTelegramPrimaryMedia>[0]>;
};

function buildTelegramMediaSsrfPolicy(apiRoot?: string, dangerouslyAllowPrivateNetwork?: boolean) {
  const hostnames = ["api.telegram.org"];
  let allowedHostnames: string[] | undefined;
  if (apiRoot) {
    try {
      const customHost = new URL(apiRoot).hostname;
      if (customHost && !hostnames.includes(customHost)) {
        hostnames.push(customHost);
        allowedHostnames = [customHost];
      }
    } catch (err) {
      logVerbose(`telegram: invalid apiRoot URL "${apiRoot}": ${String(err)}`);
    }
  }
  return {
    hostnameAllowlist: hostnames,
    ...(allowedHostnames ? { allowedHostnames } : {}),
    ...(dangerouslyAllowPrivateNetwork ? { allowPrivateNetwork: true } : {}),
    allowRfc2544BenchmarkRange: true,
  };
}

function isFileTooBigError(err: unknown): boolean {
  return FILE_TOO_BIG_RE.test(
    err instanceof GrammyError ? err.description : formatErrorMessage(err),
  );
}

function isRetryableGetFileError(err: unknown): boolean {
  if (isFileTooBigError(err)) {
    return false;
  }
  if (isRetryableTelegramApiError(err)) {
    return true;
  }
  return (
    err instanceof GrammyError &&
    err.method === "getFile" &&
    err.error_code === 400 &&
    /\bfile is temporarily unavailable\b/i.test(err.description)
  );
}

function isAbortLikeError(err: unknown): boolean {
  let current: unknown = err;
  const seen = new Set<unknown>();
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const name = "name" in current && typeof current.name === "string" ? current.name : undefined;
    const code = "code" in current && typeof current.code === "string" ? current.code : undefined;
    if (name === "AbortError" || code === "ABORT_ERR") {
      return true;
    }
    current = "cause" in current ? current.cause : "error" in current ? current.error : undefined;
  }
  return false;
}

function canReuseResolvedFileAfterRefreshError(err: unknown, signal: AbortSignal): boolean {
  if (signal.aborted || err instanceof TelegramBotApiFileTooLargeError || isAbortLikeError(err)) {
    return false;
  }
  const cause = err instanceof MediaFetchError ? err.cause : err;
  return isRetryableGetFileError(cause);
}

function resolveMediaMetadata(msg: TelegramMediaContext["message"]) {
  return {
    fileRef:
      msg.photo?.[msg.photo.length - 1] ??
      msg.video ??
      msg.video_note ??
      msg.animation ??
      msg.document ??
      msg.audio ??
      msg.voice,
    fileName:
      msg.animation?.file_name ??
      msg.document?.file_name ??
      msg.audio?.file_name ??
      msg.video?.file_name,
    mimeType:
      msg.audio?.mime_type ??
      msg.voice?.mime_type ??
      msg.video?.mime_type ??
      msg.animation?.mime_type ??
      msg.document?.mime_type,
  };
}

async function resolveTelegramFileWithRetry(
  ctx: Pick<TelegramContext, "getFile">,
  signal: AbortSignal,
  lookupBudget: { remaining: number },
): Promise<{ file_path?: string }> {
  const getFileSignal = signal as Parameters<TelegramContext["getFile"]>[0];
  const maxAttempts = Math.max(1, lookupBudget.remaining);
  try {
    for (let attempt = 1; ; attempt += 1) {
      lookupBudget.remaining = Math.max(0, lookupBudget.remaining - 1);
      try {
        return await ctx.getFile(getFileSignal);
      } catch (err) {
        if (attempt >= maxAttempts || !isRetryableGetFileError(err)) {
          throw err;
        }
        logVerbose(`telegram: getFile retry ${attempt}/${maxAttempts}`);
        try {
          await sleepWithAbort(readTelegramRetryAfterMs(err) ?? 1000 * 2 ** (attempt - 1), signal);
        } catch {
          throw err;
        }
      }
    }
  } catch (err) {
    if (isFileTooBigError(err)) {
      throw new TelegramBotApiFileTooLargeError(err);
    }
    const status = err instanceof GrammyError ? err.error_code : undefined;
    throw new MediaFetchError(
      status ? "http_error" : "fetch_failed",
      `Telegram getFile failed after retries: ${formatErrorMessage(err)}`,
      {
        cause: err,
        status,
      },
    );
  }
}

const TELEGRAM_DOWNLOAD_IDLE_TIMEOUT_MS = 30_000;
const TELEGRAM_DOWNLOAD_RESPONSE_HEADER_TIMEOUT_MS = 120_000;
const TELEGRAM_DOWNLOAD_RESET_RETRY = {
  attempts: 3,
  minDelayMs: 500,
  maxDelayMs: 2_000,
  jitter: 0.2,
} as const;

function rotateDispatcherAttempts<T>(
  attempts: readonly T[] | undefined,
  offset: number,
): T[] | undefined {
  if (!attempts || attempts.length <= 1) {
    return attempts ? [...attempts] : undefined;
  }
  const shift = offset % attempts.length;
  return shift === 0 ? [...attempts] : [...attempts.slice(shift), ...attempts.slice(0, shift)];
}

function resolveTrustedLocalTelegramRoot(
  filePath: string,
  trustedLocalFileRoots?: readonly string[],
): { rootDir: string; relativePath: string } | null {
  if (!path.isAbsolute(filePath)) {
    return null;
  }
  for (const rootDir of trustedLocalFileRoots ?? []) {
    const relativePath = path.relative(rootDir, filePath);
    if (
      relativePath === "" ||
      relativePath === ".." ||
      relativePath.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relativePath)
    ) {
      continue;
    }
    return { rootDir, relativePath };
  }
  return null;
}

const TELEGRAM_BOT_API_CONTAINER_DATA_ROOT = "/var/lib/telegram-bot-api";

function normalizeTrustedTelegramRelativeFilePath(filePath: string): string | null {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("\0")) {
    return null;
  }
  const parts = normalized.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) {
    return null;
  }
  return normalized;
}

function resolveTelegramBotApiContainerRelativePaths(filePath: string, token: string): string[] {
  if (!path.isAbsolute(filePath)) {
    return [];
  }
  const normalized = filePath.replace(/\\/g, "/");
  const prefix = `${TELEGRAM_BOT_API_CONTAINER_DATA_ROOT}/`;
  if (!normalized.startsWith(prefix)) {
    return [];
  }
  const relativePath = normalizeTrustedTelegramRelativeFilePath(normalized.slice(prefix.length));
  if (!relativePath) {
    return [];
  }
  const candidates = [relativePath];
  for (const tokenDirectory of [token, token.replaceAll(":", "~")]) {
    const tokenPrefix = `${tokenDirectory}/`;
    if (tokenDirectory && relativePath.startsWith(tokenPrefix)) {
      candidates.push(relativePath.slice(tokenPrefix.length));
    }
  }
  return [...new Set(candidates)];
}

function isTrustedLocalTelegramFileMissing(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "not-found" || error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

export async function resolveMedia(params: {
  ctx: TelegramMediaContext;
  maxBytes: number;
  token: string;
  transport?: TelegramTransport;
  apiRoot?: string;
  trustedLocalFileRoots?: readonly string[];
  dangerouslyAllowPrivateNetwork?: boolean;
  abortSignal?: AbortSignal;
  budget: AbortSignal;
}): Promise<(TelegramResolvedMedia & { path: string; fileName?: string }) | null> {
  const { ctx, ...downloadOptions } = params;
  const msg = ctx.message;
  const sticker = msg.sticker;
  if (sticker?.is_animated || sticker?.is_video) {
    logVerbose("telegram: skipping animated/video sticker (only static stickers supported)");
    return null;
  }
  const metadata = sticker
    ? { fileRef: sticker, fileName: undefined, mimeType: undefined }
    : resolveMediaMetadata(msg);
  if (!metadata.fileRef?.file_id) {
    return null;
  }
  const fileSize = metadata.fileRef.file_size;
  if (fileSize !== undefined && fileSize > params.maxBytes) {
    if (
      fileSize > TELEGRAM_BOT_API_FILE_DOWNLOAD_LIMIT_MB * 1024 * 1024 &&
      isTelegramCloudApiRoot(params.apiRoot)
    ) {
      throw new TelegramBotApiFileTooLargeError(undefined);
    }
    throw new MediaFetchError("max_bytes", "Telegram file exceeds the media byte limit");
  }
  const signal = params.abortSignal
    ? AbortSignal.any([params.abortSignal, params.budget])
    : params.budget;
  const telegramFileName = metadata.fileName;
  const mimeType = metadata.mimeType;
  let resetOnly = true;
  let downloadFailed = false;
  let routeOffset = 0;
  const lookupBudget = { remaining: TELEGRAM_GET_FILE_RETRY_ATTEMPTS };
  let lastResolvedFile: { file_path?: string } | null = null;
  const saved = await retryAsync(
    async (): Promise<Awaited<ReturnType<typeof saveRemoteMedia>>> => {
      signal.throwIfAborted();
      downloadFailed = false;
      let file: { file_path?: string };
      if (lastResolvedFile && lookupBudget.remaining <= 0) {
        file = lastResolvedFile;
      } else {
        try {
          file = await resolveTelegramFileWithRetry(ctx, signal, lookupBudget);
        } catch (err) {
          if (!lastResolvedFile || !canReuseResolvedFileAfterRefreshError(err, signal)) {
            throw err;
          }
          logVerbose(
            `telegram: getFile refresh failed transiently (${formatErrorMessage(err)}); reusing last valid file_path`,
          );
          file = lastResolvedFile;
        }
      }
      if (!file.file_path) {
        throw new Error(`Telegram getFile returned no file_path${sticker ? " for sticker" : ""}`);
      }
      lastResolvedFile = file;
      const filePath = file.file_path;
      const trustedLocalFile = resolveTrustedLocalTelegramRoot(
        filePath,
        downloadOptions.trustedLocalFileRoots,
      );
      const containerRelativePaths = trustedLocalFile
        ? []
        : resolveTelegramBotApiContainerRelativePaths(filePath, downloadOptions.token);
      const localFiles = trustedLocalFile
        ? [trustedLocalFile]
        : (downloadOptions.trustedLocalFileRoots ?? []).flatMap((rootDir) =>
            containerRelativePaths.map((relativePath) => ({ rootDir, relativePath })),
          );
      for (const { rootDir, relativePath } of localFiles) {
        let localFile;
        try {
          const root = await fsRoot(rootDir);
          localFile = await root.read(relativePath, { maxBytes: downloadOptions.maxBytes });
        } catch (err) {
          if (!trustedLocalFile && isTrustedLocalTelegramFileMissing(err)) {
            continue;
          }
          throw new MediaFetchError(
            "fetch_failed",
            `Failed to read ${trustedLocalFile ? `local Telegram Bot API media from ${filePath}` : "mapped local Telegram Bot API media"}: ${formatErrorMessage(err)}`,
            { cause: err },
          );
        }
        return await saveMediaBuffer(
          localFile.buffer,
          mimeType,
          "inbound",
          downloadOptions.maxBytes,
          telegramFileName ?? path.basename(localFile.realPath),
        );
      }
      if (path.isAbsolute(filePath)) {
        throw new MediaFetchError(
          "fetch_failed",
          `Telegram Bot API returned absolute file path ${filePath} outside trustedLocalFileRoots`,
        );
      }
      const transport = downloadOptions.transport;
      const fetchImpl = transport ? transport.sourceFetch : globalThis.fetch;
      if (!transport && !fetchImpl) {
        throw new Error("fetch is not available; set channels.telegram.proxy in config");
      }
      const apiBase = resolveTelegramApiBase(downloadOptions.apiRoot);
      const url = `${apiBase}/file/bot${downloadOptions.token}/${filePath}`;
      const rotatedAttempts = rotateDispatcherAttempts(transport?.dispatcherAttempts, routeOffset);
      let headerFallbacks = 0;
      try {
        return await saveRemoteMedia({
          url,
          fetchImpl,
          dispatcherAttempts: rotatedAttempts,
          trustExplicitProxyDns:
            transport?.dispatcherAttempts?.some(
              (attempt) => attempt.dispatcherPolicy?.mode === "explicit-proxy",
            ) ?? false,
          shouldRetryFetchError: (err) => {
            const isReset = isTelegramDownloadConnectionReset(err);
            resetOnly &&= isReset;
            const shouldRetry = shouldRetryTelegramTransportFallback(err) || isReset;
            if (shouldRetry) {
              headerFallbacks += 1;
            }
            return shouldRetry;
          },
          requestInit: { signal },
          filePathHint: filePath,
          maxBytes: downloadOptions.maxBytes,
          responseHeaderTimeoutMs: TELEGRAM_DOWNLOAD_RESPONSE_HEADER_TIMEOUT_MS,
          readIdleTimeoutMs: TELEGRAM_DOWNLOAD_IDLE_TIMEOUT_MS,
          ssrfPolicy: buildTelegramMediaSsrfPolicy(
            downloadOptions.apiRoot,
            downloadOptions.dangerouslyAllowPrivateNetwork,
          ),
          fallbackContentType: mimeType,
          originalFilename: telegramFileName,
        });
      } catch (err) {
        downloadFailed = true;
        if (rotatedAttempts && rotatedAttempts.length > 1) {
          const failedRouteIndex = Math.min(headerFallbacks, rotatedAttempts.length - 1);
          routeOffset = (routeOffset + failedRouteIndex + 1) % rotatedAttempts.length;
        }
        throw err;
      }
    },
    {
      ...TELEGRAM_DOWNLOAD_RESET_RETRY,
      label: "telegram:media-download",
      shouldRetry: (err) =>
        downloadFailed && resetOnly && !signal.aborted && isTelegramDownloadConnectionReset(err),
      onRetry: ({ attempt, maxAttempts, delayMs }) => {
        logVerbose(
          `telegram: media download retry ${attempt}/${maxAttempts} after socket reset in ${delayMs}ms`,
        );
      },
      sleep: (delay) =>
        sleepWithAbort(delay, signal).catch((cause: unknown) => {
          throw new MediaFetchError(
            "fetch_failed",
            `Telegram media download retry cancelled: ${formatErrorMessage(cause)}`,
            { cause },
          );
        }),
    },
  );
  let stickerMetadata: TelegramResolvedMedia["stickerMetadata"];
  if (sticker) {
    const cached = sticker.file_unique_id ? await getCachedSticker(sticker.file_unique_id) : null;
    const fileId = sticker.file_id ?? cached?.fileId;
    const emoji = sticker.emoji ?? cached?.emoji;
    const setName = sticker.set_name ?? cached?.setName;
    if (cached) {
      if (fileId !== cached.fileId || emoji !== cached.emoji || setName !== cached.setName) {
        await cacheSticker({ ...cached, fileId, emoji, setName });
      }
    }
    stickerMetadata = {
      emoji,
      setName,
      fileId,
      fileUniqueId: sticker.file_unique_id,
      ...(cached ? { cachedDescription: cached.description } : {}),
    };
  }
  const nativeKind = sticker ? "sticker" : (resolveTelegramPrimaryMedia(msg)?.kind ?? "document");
  return {
    id: saved.id,
    path: saved.path,
    size: saved.size,
    contentType: saved.contentType,
    ...(metadata.fileName ? { fileName: metadata.fileName } : {}),
    kind:
      nativeKind !== "sticker" && saved.contentType?.startsWith("audio/")
        ? "audio"
        : nativeKind === "document" && saved.contentType?.startsWith("image/")
          ? "image"
          : nativeKind,
    fileUniqueId: metadata.fileRef.file_unique_id,
    savedAt: Date.now(),
    ...(stickerMetadata ? { stickerMetadata } : {}),
  };
}
