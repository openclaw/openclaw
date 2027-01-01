import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import { fileExists, sanitizeUntrustedFileName } from "openclaw/plugin-sdk/security-runtime";
import { readNonBlankString } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  racePromiseWithAbortSignal,
  resolveTimeoutMs,
  withTimeout,
} from "openclaw/plugin-sdk/time-runtime";
import type { CDPSession, Download, Page } from "playwright-core";
import type {
  BrowserDownloadCandidate,
  BrowserDownloadResult,
  PendingBrowserDownload,
} from "./download-types.js";
import { writeExternalFileWithinOutputRoot } from "./output-files.js";
import { DEFAULT_DOWNLOAD_DIR } from "./paths.js";
import { browserSidePath, isSandboxBrowser } from "./pw-session-cdp-transport.js";
import { withPageScopedCdpClient } from "./pw-session.page-cdp.js";

export class DownloadGoneError extends Error {}
class DownloadOpenError extends Error {}
const OPEN_FAILED = "Could not open the download. Close any dialog, then try again.";
const SETUP_TIMEOUT_MS = 5_000;
const browserDownloads = new WeakSet<Download>();

export function canReadDownloadAgain(download: Download): boolean {
  return browserDownloads.has(download);
}

type BrowserDownloadCaptureState = {
  downloadWaiterDepth: number;
};

type BrowserDownloadPage = {
  on(event: "download", handler: (download: Download) => void): unknown;
  on(event: "close", handler: () => void): unknown;
  off(event: "download", handler: (download: Download) => void): unknown;
  off(event: "close", handler: () => void): unknown;
};

export type BrowserDownloadCaptureOptions = {
  beforeSave?: (download: BrowserDownloadCandidate, signal?: AbortSignal) => Promise<void> | void;
  pendingDownload?: PendingBrowserDownload;
  browserFilesystemLocal?: boolean;
  cancelOnBeforeSaveError?: (error: unknown) => boolean;
  claimableLater?: boolean;
  /** The timeout that the caller asked for, unset when it asked for none. */
  callerTimeoutMs?: number;
  configuredTimeoutMs?: number;
  mode?: "passive" | "explicit";
  outputPath?: string;
  outputRoot?: string;
  signal?: AbortSignal;
  readSignal?: AbortSignal;
  timeoutMessage?: string;
};

function buildManagedDownloadPath(rootDir: string, fileName: string): string {
  const id = crypto.randomUUID();
  const safeName = sanitizeUntrustedFileName(fileName, "download.bin");
  return path.join(rootDir, `${id}-${safeName}`);
}

async function openBrowserFile(send: CDPSession["send"], browserPath: string) {
  const { frameTree } = await send("Page.getFrameTree");
  const frameId = frameTree.frame.id;
  const { executionContextId } = await send("Page.createIsolatedWorld", { frameId });
  const { result: input } = await send("Runtime.evaluate", {
    contextId: executionContextId,
    expression:
      'Object.assign(document.createElementNS("http://www.w3.org/1999/xhtml", "input"), { type: "file" })',
  });
  const { objectId } = input;
  await send("DOM.setFileInputFiles", { objectId, files: [browserPath] });
  const functionDeclaration = "function() { return this.files[0]; }";
  const { result } = await send("Runtime.callFunctionOn", { objectId, functionDeclaration });
  const { uuid } = await send("IO.resolveBlob", { objectId: result.objectId ?? "" });
  return { handle: `blob:${uuid}`, objectId };
}

async function isBrowserFileGone(
  send: CDPSession["send"],
  objectId: string | undefined,
  browserPath: string,
) {
  await send("DOM.setFileInputFiles", { objectId, files: [browserPath] });
  const functionDeclaration = `function() {
    const file = this.files[0];
    const missing = (error) => error.name === "NotFoundError";
    return file.size === 0 && file.arrayBuffer().then(() => false, missing);
  }`;
  const request = { objectId, functionDeclaration, returnByValue: true, awaitPromise: true };
  return (await send("Runtime.callFunctionOn", request)).result.value === true;
}

function readerLimits(callerTimeoutMs = 0) {
  return {
    setupMs: Math.max(SETUP_TIMEOUT_MS, Math.floor(callerTimeoutMs / 3)),
    chunkMs: Math.max(30_000, callerTimeoutMs),
    probeMs: Math.max(SETUP_TIMEOUT_MS, callerTimeoutMs),
  };
}

async function* readBrowserFile(
  send: CDPSession["send"],
  file: string,
  limits: ReturnType<typeof readerLimits>,
  signal?: AbortSignal,
) {
  const open = async () => {
    signal?.throwIfAborted();
    return await openBrowserFile(send, file);
  };
  const opening = withTimeout(open().catch(open), limits.setupMs);
  const { handle, objectId } = await racePromiseWithAbortSignal(opening, signal).catch(
    (cause: unknown) => {
      signal?.throwIfAborted();
      throw new DownloadOpenError(OPEN_FAILED, { cause });
    },
  );
  try {
    for (let eof = false; !eof;) {
      signal?.throwIfAborted();
      const read = withTimeout(send("IO.read", { handle, size: 1024 * 1024 }), limits.chunkMs);
      const chunk = await racePromiseWithAbortSignal(read, signal).catch(async (cause: unknown) => {
        const gone = () => withTimeout(isBrowserFileGone(send, objectId, file), limits.probeMs);
        const probe = async () => await racePromiseWithAbortSignal(gone(), signal);
        if (!signal?.aborted && (await probe().catch(() => false))) {
          throw new DownloadGoneError("The browser lost the file. Download it again.", { cause });
        }
        throw cause;
      });
      yield Buffer.from(chunk.data, chunk.base64Encoded ? "base64" : "utf8");
      eof = chunk.eof;
    }
  } finally {
    void send("IO.close", { handle }).catch(() => {});
  }
}

async function copyFromBrowser(
  page: Page,
  file: string,
  target: string,
  signal?: AbortSignal,
  callerTimeoutMs?: number,
) {
  const limits = readerLimits(callerTimeoutMs);
  const context = page.context();
  const source = browserSidePath(context.browser(), file);
  const copy = async (reader: Page) => {
    signal?.throwIfAborted();
    const setup = new AbortController();
    const abortSetup = () => setup.abort(signal?.reason);
    const timer = setTimeout(abortSetup, limits.setupMs);
    signal?.addEventListener("abort", abortSetup, { once: true });
    const finishSetup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abortSetup);
    };
    try {
      await withPageScopedCdpClient({
        page: reader,
        signal: setup.signal,
        fn: async (send) => {
          finishSetup();
          await fs.writeFile(target, readBrowserFile(send, source, limits, signal), { signal });
        },
      });
    } catch (error) {
      signal?.throwIfAborted();
      throw setup.signal.aborted ? new DownloadOpenError(OPEN_FAILED, { cause: error }) : error;
    } finally {
      finishSetup();
    }
  };
  const open = [page, ...context.pages().filter((other) => other !== page)];
  for (const reader of open.filter((candidate) => !candidate.isClosed()).slice(0, 2)) {
    try {
      return await copy(reader);
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof DownloadOpenError) && !reader.isClosed()) {
        throw error;
      }
    }
  }
  const opening = context.newPage({ background: true });
  const spare = await withTimeout(
    racePromiseWithAbortSignal(opening, signal),
    limits.setupMs,
  ).catch((error: unknown) => {
    void opening.then((late) => late.close()).catch(() => {});
    throw error;
  });
  try {
    await copy(spare);
  } finally {
    void spare.close().catch(() => {});
  }
}

function resolveDownloadReadTimeoutMs(opts: BrowserDownloadCaptureOptions) {
  const configured = opts.configuredTimeoutMs ?? resolveTimeoutMs("plugin.browser.download", 0);
  if (opts.mode === "passive" && configured) {
    return Math.min(configured, opts.callerTimeoutMs || Infinity);
  }
  return opts.callerTimeoutMs || configured;
}

export async function saveBrowserDownload(
  download: Download,
  opts: BrowserDownloadCaptureOptions = {},
  capture?: { timeoutMs: number; readTimeoutMs: number; onReadyToPublish: () => void },
): Promise<BrowserDownloadResult> {
  const readTimeoutMs = capture?.readTimeoutMs ?? resolveDownloadReadTimeoutMs(opts);
  const readBrowserPath = opts.pendingDownload?.browserPath ?? download.path?.bind(download);
  const suggestedFilename = download.suggestedFilename() || "download.bin";
  const candidate: BrowserDownloadCandidate = {
    url: download.url() || "",
    suggestedFilename,
  };
  try {
    if (opts.pendingDownload) {
      await opts.beforeSave?.(candidate, opts.signal);
    } else {
      await opts.beforeSave?.(candidate);
    }
  } catch (error) {
    if (!opts.pendingDownload && !opts.signal?.aborted && opts.cancelOnBeforeSaveError?.(error)) {
      await download.cancel().catch(() => {});
    }
    throw error;
  }
  opts.signal?.throwIfAborted();
  const requestedPath = readNonBlankString(opts.outputPath);
  const implicitRoot = opts.outputRoot ?? DEFAULT_DOWNLOAD_DIR;
  const claimsManagedCopy =
    !requestedPath && path.resolve(implicitRoot) === path.resolve(DEFAULT_DOWNLOAD_DIR);
  if (opts.pendingDownload && claimsManagedCopy) {
    const result = await opts.pendingDownload.saved.catch((error: unknown) => {
      if (!canReadDownloadAgain(download)) {
        throw error;
      }
      return undefined;
    });
    if (result && (!canReadDownloadAgain(download) || fileExists(result.path))) {
      opts.signal?.throwIfAborted();
      capture?.onReadyToPublish();
      return result;
    }
  }
  const managedPath = requestedPath || buildManagedDownloadPath(implicitRoot, suggestedFilename);
  const savedPath = await writeExternalFileWithinOutputRoot({
    rootDir: requestedPath ? opts.outputRoot : implicitRoot,
    path: managedPath,
    write: async (tempPath) => {
      await download.saveAs(tempPath).catch(async (error: unknown) => {
        const signal = opts.readSignal ?? opts.signal;
        signal?.throwIfAborted();
        if (extractErrorCode(error) !== "ENOENT") {
          throw error;
        }
        const managed = await opts.pendingDownload?.saved.catch(() => undefined);
        if (managed && fileExists(managed.path)) {
          return await fs.copyFile(managed.path, tempPath);
        }
        const file = await readBrowserPath();
        const browser = download.page().context().browser();
        const canStream = opts.browserFilesystemLocal === false || isSandboxBrowser(browser);
        if (!canStream || !file || fileExists(file)) {
          throw error;
        }
        browserDownloads.add(download);
        const deadline =
          readTimeoutMs && (!capture || readTimeoutMs < capture.timeoutMs)
            ? AbortSignal.timeout(readTimeoutMs)
            : undefined;
        const readSignal =
          deadline && signal ? AbortSignal.any([deadline, signal]) : (deadline ?? signal);
        const reading = copyFromBrowser(download.page(), file, tempPath, readSignal, readTimeoutMs);
        await racePromiseWithAbortSignal(reading, readSignal, (aborted) => aborted.reason).catch(
          (cause: unknown) => {
            if (cause instanceof DownloadGoneError) {
              browserDownloads.delete(download);
            }
            throw cause;
          },
        );
      });
      opts.signal?.throwIfAborted();
      capture?.onReadyToPublish();
    },
  }).catch(async (error: unknown) => {
    if (!opts.pendingDownload && !opts.signal?.aborted) {
      const inSandbox =
        opts.claimableLater &&
        !(error instanceof DownloadGoneError) &&
        isSandboxBrowser(download.page().context().browser());
      if (inSandbox && (await download.failure().catch(() => "")) === null) {
        browserDownloads.add(download);
      } else {
        void download.cancel().catch(() => {});
      }
    }
    throw error;
  });
  const saved = { ...candidate, path: savedPath };
  if (opts.pendingDownload && claimsManagedCopy) {
    opts.pendingDownload.saved = Promise.resolve(saved);
  }
  return saved;
}

export function createDownloadCaptureForPage(
  page: BrowserDownloadPage,
  state: BrowserDownloadCaptureState,
  timeoutMs: number,
  opts: BrowserDownloadCaptureOptions = {},
): {
  armed: boolean;
  promise: Promise<BrowserDownloadResult>;
  cancel: () => void;
} {
  if (opts.mode !== "explicit" && state.downloadWaiterDepth > 0) {
    return {
      armed: false,
      promise: new Promise<BrowserDownloadResult>(() => {}),
      cancel: () => {},
    };
  }

  const readTimeoutMs = resolveDownloadReadTimeoutMs(opts);
  state.downloadWaiterDepth += 1;
  const operation = new AbortController();
  let done = false;
  let timer: NodeJS.Timeout | undefined;
  let handler: ((download: Download) => void) | undefined;
  let activeDownload: Download | undefined;
  let abort = () => {};
  let onClose = () => {};

  const releaseWaiter = () => {
    if (handler) {
      state.downloadWaiterDepth = Math.max(0, state.downloadWaiterDepth - 1);
      page.off("download", handler);
      page.off("close", onClose);
      handler = undefined;
    }
  };

  const retireDeadline = () => {
    clearTimeout(timer);
    timer = undefined;
  };

  const cleanup = () => {
    done = true;
    releaseWaiter();
    retireDeadline();
    opts.signal?.removeEventListener("abort", abort);
  };

  const promise = new Promise<BrowserDownloadResult>((resolve, reject) => {
    const rejectCapture = (reason: Error) => {
      if (done) {
        return;
      }
      operation.abort(reason);
      cleanup();
      void activeDownload?.cancel().catch(() => {});
      reject(reason);
    };
    handler = (download) => {
      if (done) {
        return;
      }
      activeDownload = opts.pendingDownload ? undefined : download;
      releaseWaiter();
      void saveBrowserDownload(
        download,
        { ...opts, signal: operation.signal },
        {
          timeoutMs,
          readTimeoutMs,
          onReadyToPublish: () => {
            opts.signal?.removeEventListener("abort", abort);
            retireDeadline();
          },
        },
      )
        .finally(cleanup)
        .then(resolve, reject);
    };
    onClose = () => rejectCapture(new Error("Page closed before download started."));
    page.on("close", onClose);
    page.on("download", handler);
    timer = setTimeout(
      () => {
        rejectCapture(new Error(opts.timeoutMessage ?? "Timeout waiting for download"));
      },
      Math.max(1, timeoutMs),
    ).unref();
    abort = () => {
      const reason = opts.signal?.reason;
      rejectCapture(reason instanceof Error ? reason : new Error("Download wait was cancelled"));
    };
    opts.signal?.addEventListener("abort", abort, { once: true });
    if (opts.signal?.aborted) {
      abort();
    } else if (opts.pendingDownload) {
      handler(opts.pendingDownload.download);
    }
  });

  return {
    armed: true,
    promise,
    cancel: () => {
      if (done || activeDownload) {
        return;
      }
      cleanup();
    },
  };
}
