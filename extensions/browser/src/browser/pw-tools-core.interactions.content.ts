import fs from "node:fs/promises";
import path from "node:path";
import { toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { detectMime } from "openclaw/plugin-sdk/media-mime";
import { getImageMetadata } from "openclaw/plugin-sdk/media-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { withTimeout } from "openclaw/plugin-sdk/text-utility-runtime";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import type { FileChooser, Locator, Page } from "playwright-core";
import { resolveActWaitTimeoutMs } from "./act-policy.js";
import type { CurrentDocumentPolicy } from "./cdp-page-session.js";
import {
  DEFAULT_BROWSER_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS,
  EXTENSION_RELAY_MAX_PAYLOAD_BYTES,
} from "./constants.js";
import { normalizeBrowserWaitFunctionSource } from "./evaluate-source.js";
import {
  evaluateBrowserWaitPredicate,
  type BrowserWaitPredicateState,
} from "./page-function-runtime.js";
import { resolveStrictExistingUploadPaths } from "./paths.js";
import { withPageDocumentRead } from "./pw-document-policy.js";
import { isPanelSelectOpen } from "./pw-panel-select.js";
import {
  ensurePageState,
  getPageForTargetId,
  refLocator,
  restoreRoleRefsForTarget,
} from "./pw-session.js";
import {
  assertInteractionCurrent,
  awaitActionWithAbort,
  type GuardedInteractionOptions,
  type InteractionTargetOptions,
  reconcileRemoteDialogAfterActionSettled,
  runCancellablePageInteraction,
  runGuardedPageInteraction,
  throwIfInteractionAborted,
} from "./pw-tools-core.interactions.navigation.js";
import { normalizeTimeoutMs } from "./pw-tools-core.shared.js";
import { runPageEmulationTransition } from "./pw-tools-core.state.js";
import {
  ANNOTATION_MAX_LABELS_DEFAULT,
  buildOverlayClearScript,
  buildOverlayInjectionScript,
  type CoordinateSpace,
  planAnnotations,
  type RawAnnotationInput,
  scaleAnnotations,
} from "./screenshot-annotate.js";
import {
  readScreenshotViewport,
  SCREENSHOT_VIEWPORT_EXPRESSION,
  type ScreenshotCapture,
} from "./screenshot.js";
import { matchBrowserUrlPattern } from "./url-pattern.js";

const DEFAULT_UPLOAD_MIME_TYPE = "application/octet-stream";
const PLAYWRIGHT_FILE_PAYLOAD_SIZE_LIMIT_BYTES = 50 * 1024 * 1024;
/**
 * Aggregate upload size below which the byte-payload branch is known to fit a
 * single extension-relay WebSocket message. Playwright delivers file payloads to
 * CDP-attached browsers as base64 inside an evaluate command, so the relay-safe
 * bound is three quarters of the relay's message cap, minus headroom for JSON
 * framing. Extension uploads at or above this bound take the local path handoff
 * so a file that the relay could not carry as bytes still uploads for extensions
 * with local file access.
 */
const PLAYWRIGHT_RELAY_SAFE_PAYLOAD_SIZE_BYTES =
  Math.floor((EXTENSION_RELAY_MAX_PAYLOAD_BYTES * 3) / 4) - 1024 * 1024;

async function toPlaywrightFilePayloads(paths: string[], fallbackOnPayloadLimit: boolean) {
  const stats = await Promise.all(paths.map(async (filePath) => await fs.stat(filePath)));
  const totalSize = stats.reduce((size, stat) => size + stat.size, 0);
  // Local extension handoff avoids a base64 payload larger than the relay accepts.
  if (fallbackOnPayloadLimit && totalSize >= PLAYWRIGHT_RELAY_SAFE_PAYLOAD_SIZE_BYTES) {
    return paths;
  }
  if (totalSize >= PLAYWRIGHT_FILE_PAYLOAD_SIZE_LIMIT_BYTES) {
    throw new Error(
      "Cannot set buffer larger than 50Mb, please write it to a file and pass its path instead.",
    );
  }
  return await Promise.all(
    paths.map(async (filePath, index) => {
      const buffer = await fs.readFile(filePath);
      return {
        name: path.basename(filePath),
        mimeType: (await detectMime({ buffer, filePath })) ?? DEFAULT_UPLOAD_MIME_TYPE,
        buffer,
        lastModifiedMs: stats[index]?.mtimeMs,
      };
    }),
  );
}

async function resolvePlaywrightUploadFiles(opts: GuardedInteractionOptions & { paths: string[] }) {
  return await racePromiseWithAbortSignal(
    (async () => {
      const resolved = await resolveStrictExistingUploadPaths({ requestedPaths: opts.paths });
      if (!resolved.ok) {
        throw new Error(resolved.error);
      }
      if (!(opts.ssrfPolicy && opts.browserFilesystemLocal !== true)) {
        return resolved.paths;
      }
      return await toPlaywrightFilePayloads(
        resolved.paths,
        opts.uploadPathsFallbackOnPayloadLimit === true,
      );
    })(),
    opts.signal,
    ({ reason }) => toErrorObject(reason ?? new Error("aborted"), "Non-Error rejection"),
  );
}

export async function waitForViaPlaywright(
  opts: GuardedInteractionOptions & {
    timeMs?: number;
    text?: string;
    textGone?: string;
    selector?: string;
    url?: string;
    loadState?: "load" | "domcontentloaded" | "networkidle";
    fn?: string;
    timeoutMs?: number;
  },
): Promise<void> {
  const page = await getPageForTargetId(opts);
  const timeout = resolveActWaitTimeoutMs(opts.timeoutMs);
  const fn = opts.fn;
  const predicateSource = fn ? normalizeBrowserWaitFunctionSource(fn) : "";
  const reconcileRemoteDialog = () => reconcileRemoteDialogAfterActionSettled(page, opts.signal);
  const waitForStep = async <T>(stepPromise: Promise<T>) => {
    await awaitActionWithAbort(stepPromise, opts.signal, reconcileRemoteDialog);
  };
  const waitForSettledStep = async <T>(stepPromise: Promise<T>) => {
    await stepPromise;
    reconcileRemoteDialog();
    throwIfInteractionAborted(opts.signal);
  };
  const runWaitSequence = async (
    waitFor: <T>(stepPromise: Promise<T>) => Promise<void>,
  ): Promise<void> => {
    if (opts.timeMs !== undefined) {
      await waitFor(page.waitForTimeout(opts.timeMs));
    }
    for (const field of ["text", "textGone"] as const) {
      const text = opts[field];
      if (text) {
        const state = field === "text" ? "visible" : "hidden";
        await waitFor(page.getByText(text).first().waitFor({ state, timeout }));
      }
    }
    if (opts.selector) {
      await waitFor(page.locator(opts.selector).first().waitFor({ state: "visible", timeout }));
    }
    const urlPattern = opts.url;
    if (urlPattern) {
      // A string would reach Playwright's backtracking glob RegExp, which runs
      // on this event loop against a URL the page chooses.
      await waitFor(
        page.waitForURL(
          (url) => matchBrowserUrlPattern(urlPattern, url.href, { playwright: true }),
          { timeout },
        ),
      );
    }
    if (opts.loadState) {
      await waitFor(page.waitForLoadState(opts.loadState, { timeout }));
    }
    if (fn) {
      if (opts.assertCurrent) {
        const assertion = assertInteractionCurrent(opts);
        if (assertion) {
          await assertion;
        }
        throwIfInteractionAborted(opts.signal);
      }
      // Passing the live document handle makes Playwright fail instead of
      // recreating this predicate in a replacement execution context.
      const documentHandle = await page.evaluateHandle(() => globalThis.document);
      try {
        const assertion = assertInteractionCurrent(opts);
        if (assertion) {
          await assertion;
        }
        throwIfInteractionAborted(opts.signal);
        await waitFor(
          page
            .waitForFunction(
              evaluateBrowserWaitPredicate,
              {
                document: documentHandle,
                source: predicateSource,
              } satisfies BrowserWaitPredicateState,
              { timeout },
            )
            .then((result) => result.dispose()),
        );
      } finally {
        await documentHandle.dispose();
      }
    }
  };

  // Playwright exposes no per-wait cancellation; retiring the shared
  // connection would disrupt sibling tabs. Only executable waits need the
  // request guard, which must own the full sequence before their predicate.
  // `fn` shares the explicit evaluateEnabled trust contract with evaluate;
  // this guard owns navigation during the action, not jobs trusted JS schedules later.
  if (!fn) {
    await runWaitSequence(waitForStep);
    return;
  }
  await runGuardedPageInteraction(page, opts, () => runWaitSequence(waitForSettledStep));
}

type ScreenshotOptions = CurrentDocumentPolicy & {
  fullPage?: boolean;
  type?: "png" | "jpeg";
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Effective launch mode recorded on the owned Chrome process, when known. */
  headless?: boolean;
};

async function runScreenshotOperation<T>(
  page: Page,
  opts: ScreenshotOptions,
  run: (signal: AbortSignal) => Promise<T>,
) {
  const controller = new AbortController();
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, controller.signal])
    : controller.signal;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS;
  return await withTimeout(
    runPageEmulationTransition({ state: ensurePageState(page), signal, run: () => run(signal) }),
    timeoutMs,
    {
      createError: () => {
        const error = new Error(`Screenshot via Playwright timed out after ${timeoutMs}ms`);
        controller.abort(error);
        return error;
      },
    },
  );
}

function screenshotLocator(page: Page, ref?: string, element?: string): Locator | undefined {
  return ref ? refLocator(page, ref) : element ? page.locator(element).first() : undefined;
}

async function renderHiddenTab(page: Page): Promise<() => Promise<void>> {
  const session = await page
    .context()
    .newCDPSession(page)
    .catch(() => undefined);
  if (!session) {
    return async () => {};
  }
  session.on("Page.screencastFrame", ({ sessionId }) => {
    void session.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  });
  await session
    .send("Page.startScreencast", { format: "jpeg", quality: 1, maxWidth: 1, maxHeight: 1 })
    .catch(() => {});
  return async () => {
    await session.send("Page.stopScreencast").catch(() => {});
    await session.detach().catch(() => {});
  };
}

async function capturePageScreenshot(
  page: Page,
  opts: ScreenshotOptions,
  locator?: Locator,
): Promise<
  Pick<ScreenshotCapture, "buffer" | "viewport"> & {
    clip?: { x: number; y: number; width: number };
  }
> {
  opts.signal?.throwIfAborted();
  if (locator && opts.fullPage) {
    throw new Error("fullPage is not supported for element screenshots");
  }
  // Background tabs never produce a frame, so the native capture would never settle
  // and keep this page's transition queue busy. Headless Chrome activates the tab, as
  // the raw CDP path does; headed Chrome uses renderHiddenTab below without changing focus.
  if (opts.headless !== false) {
    await page.bringToFront().catch(() => {});
  }
  const type = opts.type ?? "png";
  const emulation = ensurePageState(page).emulation;
  const owner = emulation?.metricsOwner;
  const preparation = {
    timeout: opts.timeoutMs ?? DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS,
    signal: opts.signal,
  };
  // Resolve a fixed handle with a bounded wait: an unbounded Locator screenshot
  // could keep retrying a missing selector after the caller has already timed out.
  const element = await locator?.elementHandle({ timeout: preparation.timeout });
  try {
    return await withPageDocumentRead(page, opts, async () => {
      // A DevTools screencast makes Chromium render the hidden tab for this capture
      // without activating it, so the user's visible tab and focus never change.
      const stopRendering = opts.headless === false ? await renderHiddenTab(page) : undefined;
      try {
        await element?.scrollIntoViewIfNeeded(preparation);
        opts.signal?.throwIfAborted();
        if (!owner) {
          const viewport =
            locator || opts.fullPage
              ? undefined
              : readScreenshotViewport(await page.evaluate(SCREENSHOT_VIEWPORT_EXPRESSION));
          // The outer deadline owns cancellation. Playwright's timeout rejects
          // before native capture/restoration finishes, releasing the queue too early.
          return {
            ...(viewport && { viewport }),
            buffer: await (element
              ? element.screenshot({ type, timeout: 0 })
              : page.screenshot({ type, fullPage: Boolean(opts.fullPage), timeout: 0 })),
          };
        }

        const box = element ? await element.boundingBox() : undefined;
        if (locator && (!box || !box.width || !box.height)) {
          throw new Error(
            "Cannot take a screenshot of an element that is not visible or has no size",
          );
        }
        const metrics = await owner.session.send("Page.getLayoutMetrics");
        const visual = metrics.cssVisualViewport;
        let clip = { ...metrics.cssContentSize, scale: 1 };
        if (box) {
          const x = Math.floor(box.x + visual.pageX);
          const y = Math.floor(box.y + visual.pageY);
          clip = {
            x,
            y,
            width: Math.ceil(box.x + visual.pageX + box.width) - x,
            height: Math.ceil(box.y + visual.pageY + box.height) - y,
            scale: 1,
          };
        } else if (!opts.fullPage) {
          clip = {
            x: visual.pageX,
            y: visual.pageY,
            width: Math.ceil(owner.viewport.width / visual.scale),
            height: Math.ceil(owner.viewport.height / visual.scale),
            scale: visual.scale,
          };
        }
        const captureBeyondViewport = Boolean(
          (opts.fullPage || locator) &&
          (clip.width > owner.viewport.width || clip.height > owner.viewport.height),
        );
        opts.signal?.throwIfAborted();
        // Chromium restores the capturing session's metrics. A new session or
        // Playwright's own session would replace this device owner's DPR and screen.
        const result = await owner.session.send("Page.captureScreenshot", {
          format: type,
          clip,
          captureBeyondViewport,
        });
        return {
          buffer: Buffer.from(result.data, "base64"),
          clip,
          ...(!box && !opts.fullPage && visual.scale === 1 && { viewport: owner.viewport }),
        };
      } finally {
        try {
          if (emulation?.touch) {
            // Full-page and oversized element captures can reset touch emulation.
            // Both screenshot backends restore the value set by this page's owner.
            await emulation.touch.session.send("Emulation.setTouchEmulationEnabled", {
              enabled: emulation.touch.enabled,
            });
          }
        } finally {
          await stopRendering?.();
        }
      }
    });
  } finally {
    await element?.dispose();
  }
}

export async function takeScreenshotViaPlaywright(
  opts: InteractionTargetOptions &
    ScreenshotOptions & { ref?: string; element?: string; selectMenuId?: string },
): Promise<Pick<ScreenshotCapture, "buffer" | "closedSelectMenuId" | "viewport">> {
  const page = await getPageForTargetId(opts);
  return await runScreenshotOperation(page, opts, async (signal) => {
    restoreRoleRefsForTarget({ cdpUrl: opts.cdpUrl, targetId: opts.targetId, page });
    const { buffer, viewport } = await capturePageScreenshot(
      page,
      { ...opts, signal },
      screenshotLocator(page, opts.ref, opts.element),
    );
    return {
      buffer,
      ...(viewport && { viewport }),
      ...(opts.selectMenuId && !(await isPanelSelectOpen(page, opts.selectMenuId))
        ? { closedSelectMenuId: opts.selectMenuId }
        : {}),
    };
  });
}

type LabeledScreenshotOptions = InteractionTargetOptions &
  ScreenshotOptions & {
    refs?: Record<string, { role: string; name?: string; nth?: number }>;
    ref?: string;
    element?: string;
  };

export async function screenshotWithLabelsViaPlaywright(opts: LabeledScreenshotOptions) {
  const page = await getPageForTargetId(opts);
  return await runScreenshotOperation(page, opts, async (signal) => {
    restoreRoleRefsForTarget({ cdpUrl: opts.cdpUrl, targetId: opts.targetId, page });
    const locator = screenshotLocator(
      page,
      normalizeOptionalString(opts.ref),
      normalizeOptionalString(opts.element),
    );
    await locator?.waitFor({
      state: "attached",
      timeout: opts.timeoutMs ?? DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS,
    });
    return await withPageDocumentRead(page, { ...opts, signal }, () =>
      screenshotWithLabelsOnPage(page, { ...opts, signal }),
    );
  });
}

async function screenshotWithLabelsOnPage(page: Page, opts: LabeledScreenshotOptions) {
  restoreRoleRefsForTarget({ cdpUrl: opts.cdpUrl, targetId: opts.targetId, page });
  const refKey = normalizeOptionalString(opts.ref);
  const elementSelector = normalizeOptionalString(opts.element);
  const locator = screenshotLocator(page, refKey, elementSelector);
  const space: CoordinateSpace = opts.fullPage
    ? "fullpage"
    : refKey || elementSelector
      ? "element"
      : "viewport";

  // DOM boxes use the visual viewport, including pan during mobile zoom.
  // Mixing the layout viewport here can produce negative element clips.
  const view = await page.evaluate(
    (viewportWidth) => ({
      x: window.visualViewport!.pageLeft,
      y: window.visualViewport!.pageTop,
      width: window.visualViewport!.width,
      height: window.visualViewport!.height,
      nativeCaptureWidth: Math.floor(
        (viewportWidth ?? window.innerWidth) / window.visualViewport!.scale + 1e-3,
      ),
      fullWidth: Math.max(
        document.body?.scrollWidth ?? 0,
        document.documentElement.scrollWidth,
        document.body?.offsetWidth ?? 0,
        document.documentElement.offsetWidth,
        document.body?.clientWidth ?? 0,
        document.documentElement.clientWidth,
      ),
    }),
    page.viewportSize()?.width,
  );

  let elementRect: { x: number; y: number; width: number; height: number } | undefined;
  if (space === "element") {
    const box = await locator?.boundingBox().catch(() => null);
    if (!box) {
      throw new Error(
        `screenshotWithLabelsViaPlaywright: element not found for ${
          refKey ? `ref="${refKey}"` : `selector="${elementSelector ?? ""}"`
        }`,
      );
    }
    // Convert viewport-space bbox to document space.
    elementRect = {
      x: box.x + view.x,
      y: box.y + view.y,
      width: box.width,
      height: box.height,
    };
  }

  const refs = opts.refs ?? ensurePageState(page).roleRefs ?? {};
  const refKeys = Object.keys(refs);
  const inputs: RawAnnotationInput[] = [];
  let skippedRefs = 0;
  for (const ref of refKeys) {
    const refInfo = refs[ref];
    if (refInfo === undefined) {
      continue;
    }
    const target = refLocator(page, ref);
    // Full-page tail refs cannot contribute annotations after the label budget fills.
    if (space === "fullpage" && inputs.length >= ANNOTATION_MAX_LABELS_DEFAULT) {
      skippedRefs += 1;
      continue;
    }
    const box = await target.boundingBox().catch(() => null);
    if (!box) {
      skippedRefs += 1;
      continue;
    }
    inputs.push({
      ref,
      role: refInfo.role,
      name: refInfo.name,
      doc: {
        x: box.x + view.x,
        y: box.y + view.y,
        width: box.width,
        height: box.height,
      },
    });
  }

  const origin = space === "element" ? elementRect! : space === "viewport" ? view : { x: 0, y: 0 };
  const plan = planAnnotations({
    inputs,
    space,
    scroll: origin,
    viewport: view,
    elementRect,
  });

  try {
    opts.signal?.throwIfAborted();
    if (plan.overlayItems.length > 0) {
      await page.evaluate(
        buildOverlayInjectionScript({ items: plan.overlayItems, captureY: origin.y }),
      );
    }
    const capture = await capturePageScreenshot(page, opts, locator);
    // Native viewport captures include classic scrollbars and use page scale;
    // the visual viewport still owns element positioning and visibility.
    const clip =
      capture.clip ??
      (space === "viewport"
        ? { ...view, width: view.nativeCaptureWidth }
        : {
            x: Math.floor(origin.x + 1e-3),
            y: Math.floor(origin.y + 1e-3),
            width: elementRect
              ? Math.ceil(elementRect.x + elementRect.width - 1e-3) - Math.floor(origin.x + 1e-3)
              : view.fullWidth,
          });
    const image = await getImageMetadata(capture.buffer);
    if (!image) {
      throw new Error("Cannot determine screenshot dimensions for label annotations");
    }
    // Attached Playwright sessions can capture at a different density from
    // window.devicePixelRatio. The actual image and clip own this transform.
    const scale = image.width / clip.width;
    return {
      // `labels` reports overlay boxes actually drawn on the captured image
      // (in-viewport, within budget); off-viewport refs are surfaced via
      // `annotations` but not drawn, and are reflected in `skipped`.
      buffer: capture.buffer,
      ...(capture.viewport && { viewport: capture.viewport }),
      labels: plan.overlayItems.length,
      skipped: plan.skipped + skippedRefs,
      annotations: scaleAnnotations(plan.annotations, scale, scale, {
        x: clip.x - origin.x,
        y: clip.y - origin.y,
      }),
    };
  } finally {
    await page.evaluate(buildOverlayClearScript()).catch(() => {});
  }
}

export async function setFileChooserFilesViaPlaywright(
  opts: GuardedInteractionOptions & {
    page: Page;
    fileChooser: FileChooser;
    paths: string[];
    timeoutMs: number;
  },
): Promise<void> {
  const resolvedFiles = await resolvePlaywrightUploadFiles(opts);
  await runCancellablePageInteraction(opts.page, opts, async (signal) => {
    await opts.fileChooser.setFiles(resolvedFiles, { timeout: opts.timeoutMs, signal });
  });
}

export async function setInputFilesViaPlaywright(
  opts: GuardedInteractionOptions & {
    inputRef?: string;
    element?: string;
    paths: string[];
    timeoutMs?: number;
  },
): Promise<void> {
  const page = await getPageForTargetId(opts);
  restoreRoleRefsForTarget({ cdpUrl: opts.cdpUrl, targetId: opts.targetId, page });
  if (!opts.paths.length) {
    throw new Error("paths are required");
  }
  const inputRef = normalizeOptionalString(opts.inputRef) ?? "";
  const element = normalizeOptionalString(opts.element) ?? "";
  if (inputRef && element) {
    throw new Error("inputRef and element are mutually exclusive");
  }
  if (!inputRef && !element) {
    throw new Error("inputRef or element is required");
  }

  const locator = inputRef ? refLocator(page, inputRef) : page.locator(element).first();
  const resolvedFiles = await resolvePlaywrightUploadFiles(opts);
  await runCancellablePageInteraction(
    page,
    opts,
    async (signal) =>
      await locator.setInputFiles(resolvedFiles, {
        timeout: normalizeTimeoutMs(opts.timeoutMs, DEFAULT_BROWSER_DOWNLOAD_TIMEOUT_MS),
        signal,
      }),
    inputRef || element,
  );
}
