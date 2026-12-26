import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileExists, sanitizeUntrustedFileName } from "openclaw/plugin-sdk/security-runtime";
import { readNonBlankString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { withTimeout } from "openclaw/plugin-sdk/time-runtime";
import type { CDPSession, Download, Page } from "playwright-core";
import type { BrowserDownloadCandidate, BrowserDownloadResult } from "./download-types.js";
import { writeExternalFileWithinOutputRoot } from "./output-files.js";
import { DEFAULT_DOWNLOAD_DIR } from "./paths.js";
import { withPageScopedCdpClient } from "./pw-session.page-cdp.js";

const BROWSER_FILE_CHUNK_BYTES = 1024 * 1024;
const BROWSER_FILE_OPEN_TIMEOUT_MS = 5_000;

type BrowserDownloadCaptureState = {
  downloadWaiterDepth: number;
};

export type PendingBrowserDownload = {
  download: Download;
  saved: Promise<BrowserDownloadResult>;
  claimed?: boolean;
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
  cancelOnBeforeSaveError?: (error: unknown) => boolean;
  mode?: "passive" | "explicit";
  outputPath?: string;
  outputRoot?: string;
  signal?: AbortSignal;
  timeoutMessage?: string;
};

function buildManagedDownloadPath(rootDir: string, fileName: string): string {
  const id = crypto.randomUUID();
  const safeName = sanitizeUntrustedFileName(fileName, "download.bin");
  return path.join(rootDir, `${id}-${safeName}`);
}

async function openBrowserFile(send: CDPSession["send"], browserPath: string): Promise<string> {
  const { frameTree } = await send("Page.getFrameTree");
  const { executionContextId } = await send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
  });
  const { result: input } = await send("Runtime.evaluate", {
    contextId: executionContextId,
    expression:
      'Object.assign(document.createElementNS("http://www.w3.org/1999/xhtml", "input"), { type: "file" })',
  });
  await send("DOM.setFileInputFiles", { objectId: input.objectId, files: [browserPath] });
  const { result: file } = await send("Runtime.callFunctionOn", {
    objectId: input.objectId,
    functionDeclaration: "function() { return this.files[0]; }",
  });
  const { uuid } = await send("IO.resolveBlob", { objectId: file.objectId ?? "" });
  return `blob:${uuid}`;
}

async function copyFileFromBrowser(
  page: Page,
  browserPath: string,
  outputPath: string,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await withPageScopedCdpClient({
      page,
      signal,
      fn: async (send) => {
        const handle = await withTimeout(
          openBrowserFile(send, browserPath),
          BROWSER_FILE_OPEN_TIMEOUT_MS,
          "Opening the finished download",
        );
        signal?.throwIfAborted();
        const output = await fs.open(outputPath, "w");
        try {
          for (let eof = false; !eof;) {
            const chunk = await send("IO.read", { handle, size: BROWSER_FILE_CHUNK_BYTES });
            signal?.throwIfAborted();
            await output.writeFile(
              Buffer.from(chunk.data, chunk.base64Encoded ? "base64" : "utf8"),
            );
            eof = chunk.eof;
          }
        } finally {
          await output.close();
          await send("IO.close", { handle }).catch(() => {});
        }
      },
    });
  } catch (cause) {
    signal?.throwIfAborted();
    if ((cause as NodeJS.ErrnoException).syscall) {
      throw cause;
    }
    throw new Error(
      "Could not read the finished download from the browser. Close any open dialog, keep the page open and download it again.",
      { cause },
    );
  }
}

async function writeDownload(
  download: Download,
  readBrowserPath: Download["path"],
  tempPath: string,
  opts: BrowserDownloadCaptureOptions,
): Promise<void> {
  try {
    await download.saveAs(tempPath);
  } catch (error) {
    opts.signal?.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    if (opts.pendingDownload) {
      await fs.copyFile((await opts.pendingDownload.saved).path, tempPath);
      return;
    }
    const browserPath = await readBrowserPath.call(download);
    if (fileExists(browserPath)) {
      throw error;
    }
    await copyFileFromBrowser(download.page(), browserPath, tempPath, opts.signal);
  }
}

export async function saveBrowserDownload(
  download: Download,
  opts: BrowserDownloadCaptureOptions = {},
  onReadyToPublish?: () => void,
): Promise<BrowserDownloadResult> {
  const { path: readBrowserPath } = download;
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
  if (
    opts.pendingDownload &&
    !requestedPath &&
    path.resolve(implicitRoot) === path.resolve(DEFAULT_DOWNLOAD_DIR)
  ) {
    const result = await opts.pendingDownload.saved;
    opts.signal?.throwIfAborted();
    onReadyToPublish?.();
    return result;
  }
  const managedPath = requestedPath || buildManagedDownloadPath(implicitRoot, suggestedFilename);
  const savedPath = await writeExternalFileWithinOutputRoot({
    rootDir: requestedPath ? opts.outputRoot : implicitRoot,
    path: managedPath,
    write: async (tempPath) => {
      await writeDownload(download, readBrowserPath, tempPath, opts);
      opts.signal?.throwIfAborted();
      onReadyToPublish?.();
    },
  }).catch((error: unknown) => {
    if (!opts.pendingDownload && !opts.signal?.aborted) {
      void download.cancel().catch(() => {});
    }
    throw error;
  });
  return { ...candidate, path: savedPath };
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
      void saveBrowserDownload(download, { ...opts, signal: operation.signal }, () => {
        opts.signal?.removeEventListener("abort", abort);
        retireDeadline();
      })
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
