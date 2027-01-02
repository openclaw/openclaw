import path from "node:path";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  fileExists,
  isPrivateNetworkAllowedByPolicy,
  normalizeHostname,
} from "openclaw/plugin-sdk/security-runtime";
import { readNonBlankString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/temp-path";
import type { ElementHandle, FileChooser, Frame, Page } from "playwright-core";
import { DEFAULT_BROWSER_DOWNLOAD_TIMEOUT_MS } from "./constants.js";
import type {
  BrowserDownloadCandidate,
  BrowserDownloadResult,
  PendingBrowserDownload,
} from "./download-types.js";
import {
  assertBrowserNavigationAllowed,
  assertBrowserNavigationResultAllowed,
  type BrowserNavigationPolicyOptions,
  InvalidBrowserNavigationUrlError,
  parseBrowserNavigationUrl,
} from "./navigation-guard.js";
import { resolveStrictExistingUploadPaths } from "./paths.js";
import { createDownloadCaptureForPage, DownloadGoneError } from "./pw-download-capture.js";
import {
  armObservedDialogResponseOnPage,
  ensurePageState,
  getPageForTargetId,
  isPolicyDenyNavigationError,
  refLocator,
  respondToObservedDialogOnPage,
  restoreRoleRefsForTarget,
  withPageNavigationRequestGuard,
} from "./pw-session.js";
import { clickViaPlaywright } from "./pw-tools-core.interactions.actions.js";
import { setFileChooserFilesViaPlaywright } from "./pw-tools-core.interactions.content.js";
import {
  awaitActionWithAbort,
  assertInteractionCurrent,
  BrowserInteractionAuthorityError,
  hasInteractionNavigationPolicy,
  interactionNavigationPolicy,
  type InteractionTargetOptions,
  type NavigationTargetOptions,
  runCancellablePageInteraction,
} from "./pw-tools-core.interactions.navigation.js";
import {
  bumpDownloadArmId,
  bumpUploadArmId,
  normalizeTimeoutMs,
  requireRef,
  toAIFriendlyError,
} from "./pw-tools-core.shared.js";

async function dismissFileChooser(page: Page): Promise<void> {
  await page.keyboard.press("Escape").catch(() => {});
}

// Origin a frame's document runs in, as the browser reports it. about:blank and srcdoc
// frames take their origin from the document that created them.
function frameWebOrigin(frame: Frame): string | undefined {
  for (let current: Frame | null = frame; current; current = current.parentFrame()) {
    const url = current.url();
    const parsed = URL.parse(url);
    if (parsed?.protocol === "http:" || parsed?.protocol === "https:") {
      return parsed.origin;
    }
    if (url !== "about:blank" && url !== "about:srcdoc") {
      return undefined;
    }
  }
  return undefined;
}

async function chooserOpenedFrom(
  fileChooser: FileChooser,
  clicked: ElementHandle,
  signal: AbortSignal,
): Promise<boolean> {
  const input = fileChooser.element();
  const [inputFrame, clickedFrame] = await awaitActionWithAbort(
    Promise.all([input.ownerFrame(), clicked.ownerFrame()]),
    signal,
  );
  if (!inputFrame || !clickedFrame) {
    return false;
  }
  if (inputFrame !== clickedFrame) {
    // A control may open a file input inside a same-origin frame it can script.
    const origin = frameWebOrigin(clickedFrame);
    return origin !== undefined && origin === frameWebOrigin(inputFrame);
  }
  try {
    return await awaitActionWithAbort(
      input.evaluate((node, other) => node.ownerDocument === other.ownerDocument, clicked),
      signal,
    );
  } catch {
    signal.throwIfAborted();
    return false;
  }
}

type ActiveUpload = {
  controller: AbortController;
  settled: Promise<void>;
};

const activeUploads = new WeakMap<Page, ActiveUpload>();

function createExplicitDownloadCapture(
  params: BrowserNavigationPolicyOptions & {
    page: Page;
    state: ReturnType<typeof ensurePageState>;
    timeoutMs: number;
    callerTimeoutMs?: number;
    browserFilesystemLocal?: boolean;
    outPath?: string;
    rootDir?: string;
    signal?: AbortSignal;
    beforeSave?: (download: BrowserDownloadCandidate) => Promise<void> | void;
    pendingDownload?: PendingBrowserDownload;
  },
) {
  const pending = params.pendingDownload;
  if (!pending) {
    params.state.armIdDownload = bumpDownloadArmId();
  }
  const armId = params.state.armIdDownload;
  return createDownloadCaptureForPage(params.page, params.state, params.timeoutMs, {
    mode: "explicit",
    pendingDownload: params.pendingDownload,
    callerTimeoutMs: params.callerTimeoutMs,
    browserFilesystemLocal: params.browserFilesystemLocal,
    outputPath: params.outPath,
    outputRoot: params.rootDir,
    signal: params.signal,
    cancelOnBeforeSaveError: () => params.state.armIdDownload === armId,
    beforeSave: async (download, signal = params.signal) => {
      if (!pending && params.state.armIdDownload !== armId) {
        throw new Error("Download was superseded by another waiter");
      }
      if (params.ssrfPolicy !== undefined || params.browserProxyMode !== undefined) {
        await assertBrowserNavigationResultAllowed({
          url: download.url,
          ssrfPolicy: params.ssrfPolicy,
          browserProxyMode: params.browserProxyMode,
          signal,
        });
      }
      await params.beforeSave?.(download);
      if (!pending && params.state.armIdDownload !== armId) {
        throw new Error("Download was superseded by another waiter");
      }
    },
  });
}

function resolveImplicitDownloadRoot(): string {
  return path.join(resolvePreferredOpenClawTmpDir(), "downloads");
}

type UploadOptions = NavigationTargetOptions & {
  ref?: string;
  paths?: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
};

async function runFileUpload(opts: UploadOptions): Promise<void> {
  opts.signal?.throwIfAborted();
  const atomic = opts.ref !== undefined;
  const armId = bumpUploadArmId();
  const timeout = normalizeTimeoutMs(opts.timeoutMs, DEFAULT_BROWSER_DOWNLOAD_TIMEOUT_MS);
  const controller = new AbortController();
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, controller.signal])
    : controller.signal;
  const armed = createDeferred<void>();
  let started = false;
  let deadline = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const startDeadline = () => {
    deadline = performance.now() + timeout;
    timer = setTimeout(
      () =>
        controller.abort(new Error(`Timeout ${timeout}ms exceeded while completing file upload`)),
      timeout,
    );
  };
  if (atomic) {
    startDeadline();
  }
  const completion = (async () => {
    const page = await awaitActionWithAbort(getPageForTargetId(opts), signal);
    signal.throwIfAborted();
    if (opts.assertCurrent) {
      await assertInteractionCurrent(opts);
      signal.throwIfAborted();
    }
    const state = ensurePageState(page);
    if (state.armIdUpload > armId) {
      throw new Error("File upload was superseded by another waiter");
    }
    state.armIdUpload = armId;
    const previous = activeUploads.get(page);
    const execution = Promise.resolve().then(async () => {
      await previous?.settled;
      signal.throwIfAborted();
      if (opts.assertCurrent) {
        await assertInteractionCurrent(opts);
        signal.throwIfAborted();
      }
      started = true;
      if (!atomic) {
        startDeadline();
      }
      const chooser = page.waitForEvent("filechooser", { timeout: 0, signal });
      void chooser.catch(() => {});
      const completionOptions = atomic ? opts : { ...opts, assertCurrent: undefined };
      armed.resolve();
      let chooserAcquired = false;
      let clicked: ElementHandle | undefined;
      try {
        if (atomic) {
          restoreRoleRefsForTarget({ cdpUrl: opts.cdpUrl, targetId: opts.targetId, page });
          clicked = await awaitActionWithAbort(
            refLocator(page, opts.ref!).elementHandle({
              timeout: Math.max(1, deadline - performance.now()),
            }),
            signal,
          );
          signal.throwIfAborted();
          await clickViaPlaywright({
            ...opts,
            ref: opts.ref!,
            timeoutMs: Math.max(1, deadline - performance.now()),
            resolvedPage: page,
            signal,
          });
        }
        const fileChooser = await chooser;
        chooserAcquired = true;
        signal.throwIfAborted();
        if (clicked && !(await chooserOpenedFrom(fileChooser, clicked, signal))) {
          await dismissFileChooser(page);
          throw new Error("File chooser did not open from the clicked element's page");
        }
        let paths = opts.paths ?? [];
        if (!atomic) {
          const resolved = await awaitActionWithAbort(
            resolveStrictExistingUploadPaths({ requestedPaths: paths }),
            signal,
          );
          signal.throwIfAborted();
          if (!paths.length || !resolved.ok) {
            await dismissFileChooser(page);
            return;
          }
          paths = resolved.paths;
        }
        await setFileChooserFilesViaPlaywright({
          ...completionOptions,
          page,
          fileChooser,
          paths,
          timeoutMs: Math.max(1, deadline - performance.now()),
          signal,
        });
        signal.throwIfAborted();
      } catch (error) {
        controller.abort(error);
        if (chooserAcquired && error instanceof BrowserInteractionAuthorityError) {
          await dismissFileChooser(page);
        }
        if (
          error instanceof Error &&
          error.name === "AbortError" &&
          error.cause === signal.reason
        ) {
          signal.throwIfAborted();
        }
        throw error;
      } finally {
        await chooser.catch(() => {});
        // Never let releasing the handle hold the upload queue on a frozen page.
        void clicked?.dispose().catch(() => {});
      }
    });
    const active = {
      controller,
      settled: execution.then(
        () => {},
        () => {},
      ),
    };
    activeUploads.set(page, active);
    previous?.controller.abort(new Error("File upload was superseded by another waiter"));
    try {
      await execution;
    } finally {
      if (activeUploads.get(page) === active) {
        activeUploads.delete(page);
      }
    }
  })().finally(() => {
    clearTimeout(timer);
  });
  void completion.catch(() => {});
  try {
    await awaitActionWithAbort(
      atomic ? completion : Promise.race([armed.promise, completion]),
      signal,
    );
  } catch (error) {
    if (atomic && started) {
      await completion;
    }
    throw error;
  }
}

export async function armFileUploadViaPlaywright(
  opts: Omit<UploadOptions, "ref" | "signal">,
): Promise<void> {
  await runFileUpload(opts);
}

export async function uploadViaPlaywright(
  opts: UploadOptions & { ref: string; paths: string[] },
): Promise<void> {
  await runFileUpload(opts);
}

export async function armDialogViaPlaywright(
  opts: InteractionTargetOptions & {
    dialogId?: string;
    accept: boolean;
    promptText?: string;
    timeoutMs?: number;
  },
): Promise<void> {
  const page = await getPageForTargetId(opts);
  const timeout = normalizeTimeoutMs(opts.timeoutMs, DEFAULT_BROWSER_DOWNLOAD_TIMEOUT_MS);
  if (opts.assertCurrent) {
    await assertInteractionCurrent(opts);
  }
  try {
    await respondToObservedDialogOnPage({
      page,
      accept: opts.accept,
      closedBy: "agent",
      ...(opts.dialogId !== undefined ? { dialogId: opts.dialogId } : {}),
      ...(opts.promptText !== undefined ? { promptText: opts.promptText } : {}),
    });
    return;
  } catch (err) {
    if (opts.dialogId || (err instanceof Error && !err.message.includes("No dialog is pending"))) {
      throw err;
    }
  }

  if (opts.assertCurrent) {
    await assertInteractionCurrent(opts);
  }
  armObservedDialogResponseOnPage({
    page,
    accept: opts.accept,
    timeoutMs: timeout,
    ...(opts.promptText !== undefined ? { promptText: opts.promptText } : {}),
  });
}

export async function waitForDownloadViaPlaywright(
  opts: NavigationTargetOptions & {
    path?: string;
    rootDir?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<BrowserDownloadResult> {
  const page = await getPageForTargetId(opts);
  const state = ensurePageState(page);
  const timeout = normalizeTimeoutMs(opts.timeoutMs, 120_000);
  const navigationPolicy = interactionNavigationPolicy(opts);
  const policyDenial = new AbortController();
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, policyDenial.signal])
    : policyDenial.signal;
  let pendingDownload: PendingBrowserDownload | undefined;
  let retirePendingDownload = false;
  const waitForCapture = async () => {
    if (opts.assertCurrent) {
      await assertInteractionCurrent(opts);
    }
    signal.throwIfAborted();
    pendingDownload = state.unreportedDownloads?.find((download) => !download.claimed);
    if (pendingDownload) {
      pendingDownload.claimed = true;
    }
    const capture = createExplicitDownloadCapture({
      page,
      state,
      timeoutMs: timeout,
      callerTimeoutMs: opts.timeoutMs && timeout,
      browserFilesystemLocal: opts.browserFilesystemLocal,
      outPath: opts.path,
      rootDir: opts.path?.trim() ? opts.rootDir : (opts.rootDir ?? resolveImplicitDownloadRoot()),
      signal,
      ...navigationPolicy,
      pendingDownload,
    });
    return await capture.promise.catch((error: unknown) => {
      retirePendingDownload =
        !signal.aborted &&
        (isPolicyDenyNavigationError(error) || error instanceof DownloadGoneError);
      throw error;
    });
  };
  try {
    const result = !hasInteractionNavigationPolicy(navigationPolicy)
      ? await waitForCapture()
      : await withPageNavigationRequestGuard({
          page,
          ...navigationPolicy,
          failOnDeniedSubframe: true,
          onPolicyDenied: (event) => {
            if (event.state === "detected") {
              policyDenial.abort(
                event.error instanceof Error
                  ? event.error
                  : new Error("Browser navigation blocked by policy", { cause: event.error }),
              );
            }
          },
          action: waitForCapture,
        });
    if (pendingDownload) {
      signal.throwIfAborted();
      retirePendingDownload = true;
      if (!fileExists(result.path)) {
        throw new Error("Saved download is no longer available");
      }
    }
    return result;
  } finally {
    if (pendingDownload) {
      if (retirePendingDownload) {
        const index = state.unreportedDownloads?.indexOf(pendingDownload) ?? -1;
        if (index >= 0) {
          state.unreportedDownloads?.splice(index, 1);
        }
      } else {
        pendingDownload.claimed = false;
      }
    }
  }
}

export async function downloadViaPlaywright(
  opts: NavigationTargetOptions & {
    ref: string;
    path: string;
    rootDir?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<BrowserDownloadResult> {
  const page = await getPageForTargetId(opts);
  if (opts.assertCurrent) {
    await assertInteractionCurrent(opts);
  }
  const state = ensurePageState(page);
  restoreRoleRefsForTarget({ cdpUrl: opts.cdpUrl, targetId: opts.targetId, page });
  const timeout = normalizeTimeoutMs(opts.timeoutMs, 120_000);

  const ref = requireRef(opts.ref);
  const outPath = readNonBlankString(opts.path);
  if (!outPath) {
    throw new Error("path is required");
  }

  const capture = createExplicitDownloadCapture({
    page,
    state,
    timeoutMs: timeout,
    callerTimeoutMs: opts.timeoutMs && timeout,
    browserFilesystemLocal: opts.browserFilesystemLocal,
    outPath,
    rootDir: opts.rootDir,
    signal: opts.signal,
    ssrfPolicy: opts.ssrfPolicy,
    browserProxyMode: opts.browserProxyMode,
  });
  void capture.promise.catch(() => {});
  try {
    const locator = refLocator(page, ref);
    await runCancellablePageInteraction(
      page,
      { ...opts, failOnDeniedSubframe: true },
      async (signal) => await locator.click({ timeout, signal }),
      ref,
    );
  } catch (err) {
    capture.cancel();
    throw opts.signal?.aborted && opts.signal.reason instanceof Error
      ? opts.signal.reason
      : toAIFriendlyError(err, ref);
  }
  return await capture.promise;
}

export async function downloadCurrentDocumentViaPlaywright(
  opts: NavigationTargetOptions & {
    expectedUrl: string;
    rootDir?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<BrowserDownloadResult> {
  opts.signal?.throwIfAborted();
  const expectedUrl = opts.expectedUrl;
  const parsed = parseBrowserNavigationUrl(expectedUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new InvalidBrowserNavigationUrlError("Only HTTP(S) documents can be downloaded");
  }
  const hasHostnameRestrictions = [
    ...(opts.ssrfPolicy?.hostnameAllowlist ?? []),
    ...(opts.ssrfPolicy?.blockedHostnames ?? []),
  ].some((pattern) => {
    const normalized = normalizeHostname(pattern);
    return normalized.length > 0 && normalized !== "*";
  });
  if (!isPrivateNetworkAllowedByPolicy(opts.ssrfPolicy) || hasHostnameRestrictions) {
    throw new InvalidBrowserNavigationUrlError(
      "Current-document downloads are unavailable under this browser network policy because download redirects cannot be inspected",
    );
  }
  const operation = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, operation.signal]) : operation.signal;
  let page: Page | undefined;
  const changedError = () => new Error("The tab changed before its download completed. Try again.");
  const assertCurrentDocument = () => {
    signal.throwIfAborted();
    if (!page || page.isClosed() || page.url() !== expectedUrl) {
      throw changedError();
    }
  };
  const onClose = () => operation.abort(changedError());
  const onNavigation = (frame: Frame) => {
    if (frame === page?.mainFrame()) {
      operation.abort(changedError());
    }
  };
  try {
    page = await awaitActionWithAbort(getPageForTargetId(opts), signal);
    page.on("close", onClose);
    page.on("framenavigated", onNavigation);
    assertCurrentDocument();
    await awaitActionWithAbort(
      assertBrowserNavigationAllowed({
        url: page.url(),
        ssrfPolicy: opts.ssrfPolicy,
        browserProxyMode: opts.browserProxyMode,
        signal,
      }),
      signal,
    );
    assertCurrentDocument();
    if (opts.assertCurrent) {
      await assertInteractionCurrent(opts);
      assertCurrentDocument();
    }
    const timeout = normalizeTimeoutMs(opts.timeoutMs, DEFAULT_BROWSER_DOWNLOAD_TIMEOUT_MS);
    const capture = createExplicitDownloadCapture({
      page,
      state: ensurePageState(page),
      timeoutMs: timeout,
      callerTimeoutMs: opts.timeoutMs && timeout,
      browserFilesystemLocal: opts.browserFilesystemLocal,
      rootDir: opts.rootDir ?? resolveImplicitDownloadRoot(),
      signal,
      beforeSave: async (download) => {
        try {
          assertCurrentDocument();
          await assertBrowserNavigationAllowed({
            url: download.url,
            ssrfPolicy: opts.ssrfPolicy,
            browserProxyMode: opts.browserProxyMode,
            signal,
          });
          assertCurrentDocument();
        } catch (error) {
          operation.abort(error);
          throw error;
        }
      },
    });
    void capture.promise.catch(() => {});
    try {
      assertCurrentDocument();
      const trigger = page.evaluate(
        ({ expectedUrl: documentUrl, deadline }) => {
          if (location.href !== documentUrl || Date.now() >= deadline) {
            throw new Error("The tab changed before its download started. Try again.");
          }
          const anchor = document.createElement("a");
          anchor.href = location.href;
          anchor.download = "";
          anchor.click();
        },
        { expectedUrl, deadline: Date.now() + timeout },
      );
      await Promise.race([trigger, capture.promise]);
      return await capture.promise;
    } catch (error) {
      operation.abort(error);
      throw error;
    }
  } finally {
    page?.off("close", onClose);
    page?.off("framenavigated", onNavigation);
  }
}
