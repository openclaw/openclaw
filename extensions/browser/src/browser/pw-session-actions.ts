import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type { SsrFPolicy } from "openclaw/plugin-sdk/security-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import type { Browser, Page, Response } from "playwright-core";
import { resolveBrowserNavigationTimeoutMs } from "./act-policy.js";
import { readCdpCurrentHistoryUrl } from "./cdp-page-session.js";
import { isSelectableCdpBrowserTarget } from "./cdp-target-filter.js";
import {
  appendCdpPath,
  assertCdpEndpointAllowed,
  fetchJson,
  normalizeCdpHttpBaseForJsonEndpoints,
  scopeCdpPolicyToConfiguredEndpoint,
  withCdpSocket,
} from "./cdp.helpers.js";
import { AX_REF_PATTERN, normalizeCdpWsUrl } from "./cdp.js";
import { DEFAULT_BROWSER_ACTION_TIMEOUT_MS } from "./constants.js";
import { resolveBrowserEngine } from "./engines/registry.js";
import type { BrowserEngineId } from "./engines/types.js";
import {
  withBrowserNavigationPolicy,
  assertBrowserNavigationAllowed,
  type BrowserNavigationPolicyOptions,
} from "./navigation-guard.js";
import { getPlaywrightCore } from "./playwright-core.runtime.js";
import {
  filterObservedBrowserState,
  type BrowserObservationPolicy,
} from "./pw-observation-policy.js";
import {
  clearBlockedPageRef,
  clearBlockedPageRefsForCdpUrl,
  clearBlockedTarget,
  closeConnectionScopedPageBrowser,
  clearBlockedTargetsForCdpUrl,
  connectBrowser,
  evictStalePlaywrightBrowserConnection,
  getAllPages,
  getPageForTargetId,
  isBlockedPageRef,
  isBlockedTarget,
  isRecoverablePlaywrightDisconnectError,
  pageTargetInfo,
  retirePlaywrightBrowserConnectionExact,
  ensureContextState,
} from "./pw-session-connection.js";
import {
  cachedByCdpUrl,
  connectingByCdpUrl,
  pageStates,
  type BrowserObservedState,
} from "./pw-session-contracts.js";
import {
  assertPageNavigationCompletedSafely,
  gotoPageWithNavigationGuard,
  isPolicyDenyNavigationError,
} from "./pw-session-navigation.js";
import { pageCloseClosesConnection } from "./pw-session-page-target.js";
import type { PlaywrightOwnedPage } from "./pw-session-page.types.js";
import {
  ensurePageState,
  getObservedBrowserStateForPage,
  normalizeCdpUrl,
} from "./pw-session-state.js";
import { guardHeadlessContexts } from "./pw-session-webauthn.js";
import {
  BROWSER_REF_MARKER_ATTRIBUTE,
  readDocumentIdentitiesForPage,
  withPageScopedCdpClient,
} from "./pw-session.page-cdp.js";
import { prepareTabAudio } from "./pw-tab-audio.js";
import { dispatchBrowserTabClose, readBrowserDashboardTabs } from "./session-tab-store.js";

const DEFAULT_OPEN_NAVIGATION_TIMEOUT_MS = 30_000;

export async function getObservedBrowserStateViaPlaywright(
  opts: BrowserObservationPolicy & {
    cdpUrl: string;
    targetId?: string;
    cdpPolicy: SsrFPolicy;
  },
): Promise<BrowserObservedState> {
  const page = await getPageForTargetId(opts);
  return await filterObservedBrowserState(getObservedBrowserStateForPage(page), opts);
}

export async function getDocumentIdentitiesViaPlaywright(opts: {
  cdpUrl: string;
  cdpPolicy: SsrFPolicy;
  targetId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}) {
  const page = await getPageForTargetId(opts);
  return await readDocumentIdentitiesForPage(page, opts.timeoutMs, opts.signal);
}

export async function getCurrentHistoryUrlViaPlaywright(opts: {
  cdpUrl: string;
  cdpPolicy: SsrFPolicy;
  targetId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}) {
  opts.signal?.throwIfAborted();
  const page = await getPageForTargetId(opts);
  const url = await withPageScopedCdpClient({
    page,
    fn: readCdpCurrentHistoryUrl,
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
  });
  opts.signal?.throwIfAborted();
  return url;
}

export function refLocator(page: Page, ref: string) {
  const normalized = ref.startsWith("@")
    ? ref.slice(1)
    : ref.startsWith("ref=")
      ? ref.slice(4)
      : ref;

  const state = pageStates.get(page);
  const isMainFrameAiRef = /^f0e\d+$/.test(normalized);
  if (
    /^e\d+$/.test(normalized) ||
    AX_REF_PATTERN.test(normalized) ||
    state?.roleRefsMode === "role" ||
    (isMainFrameAiRef && !state?.roleRefsMode)
  ) {
    const info = state?.roleRefs?.[normalized];
    if (!info) {
      throw new Error(
        `Unknown ref "${normalized}". Run a new snapshot and use a ref from that snapshot.`,
      );
    }
    const scope = state?.roleRefsFrame ?? page;
    if (info.domMarker) {
      return scope.locator(`[${BROWSER_REF_MARKER_ATTRIBUTE}="${normalized}"]`);
    }
    const locator = scope.getByRole(info.role as never, {
      name: info.name ?? /^$|^.{901,}$/s,
      exact: true,
    });
    return info.nth !== undefined ? locator.nth(info.nth) : locator;
  }

  return page.locator(`aria-ref=${isMainFrameAiRef ? normalized.slice(2) : normalized}`);
}

export async function closePlaywrightBrowserConnection(opts?: { cdpUrl?: string }): Promise<void> {
  const normalized = opts?.cdpUrl ? normalizeCdpUrl(opts.cdpUrl) : null;

  if (normalized) {
    await retirePlaywrightBrowserConnectionExact({ cdpUrl: normalized }).close();
    return;
  }

  const cdpUrls = new Set([...cachedByCdpUrl.keys(), ...connectingByCdpUrl.keys()]);
  clearBlockedTargetsForCdpUrl();
  clearBlockedPageRefsForCdpUrl();
  const results = await Promise.allSettled(
    [...cdpUrls].map(
      async (cdpUrl) => await retirePlaywrightBrowserConnectionExact({ cdpUrl }).close(),
    ),
  );
  const failed = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failed) {
    throw failed.reason;
  }
}

function cdpSocketNeedsAttach(wsUrl: string): boolean {
  const pathname = URL.parse(wsUrl)?.pathname ?? "";
  return (
    pathname === "/cdp" || pathname.endsWith("/cdp") || pathname.includes("/devtools/browser/")
  );
}

async function tryTerminateExecutionViaCdp(opts: {
  cdpUrl: string;
  targetId: string;
  cdpPolicy: SsrFPolicy;
  isCurrent: () => boolean;
}): Promise<void> {
  await assertCdpEndpointAllowed(opts.cdpUrl, opts.cdpPolicy);
  const cdpControlPolicy = scopeCdpPolicyToConfiguredEndpoint(opts.cdpUrl, opts.cdpPolicy);
  const cdpHttpBase = normalizeCdpHttpBaseForJsonEndpoints(opts.cdpUrl);
  const listUrl = appendCdpPath(cdpHttpBase, "/json/list");

  const pages = await fetchJson<
    Array<{
      id?: string;
      webSocketDebuggerUrl?: string;
    }>
  >(
    listUrl,
    resolveTimeoutMs("plugin.browser.playwright.target-discovery", 2000),
    undefined,
    cdpControlPolicy,
  );
  if (!pages || pages.length === 0 || !opts.isCurrent()) {
    return;
  }

  const targetId = normalizeOptionalString(opts.targetId) ?? "";
  const target = pages.find((p) => normalizeOptionalString(p.id) === targetId);
  const wsUrlRaw = normalizeOptionalString(target?.webSocketDebuggerUrl) ?? "";
  if (!wsUrlRaw) {
    return;
  }
  const wsUrl = normalizeCdpWsUrl(wsUrlRaw, cdpHttpBase);
  const wsPin = await assertCdpEndpointAllowed(wsUrl, cdpControlPolicy, {
    source: "discovered",
    configuredUrl: opts.cdpUrl,
  });
  const needsAttach = cdpSocketNeedsAttach(wsUrl);
  if (!opts.isCurrent()) {
    return;
  }

  await withCdpSocket(
    wsUrl,
    async (send) => {
      let sessionId: string | undefined;
      if (needsAttach) {
        const attached = (await send("Target.attachToTarget", {
          targetId: opts.targetId,
          flatten: true,
        })) as { sessionId?: unknown };
        sessionId = normalizeOptionalString(attached?.sessionId);
      }
      if (opts.isCurrent()) {
        await send("Runtime.terminateExecution", undefined, sessionId);
      }
      if (sessionId) {
        void send("Target.detachFromTarget", { sessionId }).catch(() => {});
      }
    },
    {
      handshakeTimeoutMs: resolveTimeoutMs("plugin.browser.playwright.target-handshake", 2000),
      commandTimeoutMs: resolveTimeoutMs("plugin.browser.playwright.target-command", 1500),
      lookup: wsPin?.lookup,
    },
  );
}

export async function forceDisconnectPlaywrightForTarget(opts: {
  cdpUrl: string;
  page: Page;
  targetId?: string;
  cdpPolicy: SsrFPolicy;
}): Promise<void> {
  const normalized = normalizeCdpUrl(opts.cdpUrl);
  const browser = opts.page.context().browser();
  const cur = cachedByCdpUrl.get(normalized);
  if (!browser || cur?.browser !== browser) {
    return;
  }

  const targetId = normalizeOptionalString(opts.targetId) ?? "";
  if (targetId) {
    await tryTerminateExecutionViaCdp({
      cdpUrl: normalized,
      targetId,
      cdpPolicy: opts.cdpPolicy,
      isCurrent: () => cachedByCdpUrl.get(normalized) === cur,
    }).catch(() => {});
  }

  evictStalePlaywrightBrowserConnection(normalized, browser);
}

async function withPlaywrightSafeReadReconnect<T>(
  opts: {
    cdpUrl: string;
    engine?: BrowserEngineId;
    cdpPolicy: SsrFPolicy;
    signal: AbortSignal;
  },
  run: (browser: Browser) => Promise<T>,
): Promise<T> {
  const connected = await connectBrowser(opts.cdpUrl, opts.cdpPolicy, undefined, opts.engine);
  try {
    return await run(connected.browser);
  } catch (err) {
    if (
      !resolveBrowserEngine(connected.engine).canReconnectForSafeReads ||
      !isRecoverablePlaywrightDisconnectError(err) ||
      opts.signal.aborted
    ) {
      throw err;
    }
    evictStalePlaywrightBrowserConnection(opts.cdpUrl, connected.browser);
    if (opts.signal.aborted) {
      throw err;
    }
    const retry = await connectBrowser(opts.cdpUrl, opts.cdpPolicy, undefined, opts.engine);
    return await run(retry.browser);
  }
}

export async function listPagesViaPlaywright(opts: {
  cdpUrl: string;
  engine?: BrowserEngineId;
  cdpPolicy: SsrFPolicy;
  timeoutMs?: number;
  requireCompleteTargetList?: boolean;
  signal?: AbortSignal;
}) {
  const timeoutMs =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs)
      ? Math.max(1, Math.floor(opts.timeoutMs))
      : opts.requireCompleteTargetList
        ? resolveTimeoutMs("plugin.browser.action", DEFAULT_BROWSER_ACTION_TIMEOUT_MS)
        : undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  const onAbort = () =>
    controller.abort(
      opts.signal?.reason instanceof Error
        ? opts.signal.reason
        : new Error("Playwright page enumeration was aborted."),
    );
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  if (opts.signal?.aborted) {
    onAbort();
  }
  if (timeoutMs !== undefined) {
    timer = setTimeout(() => {
      controller.abort(new Error(`Playwright page enumeration timed out after ${timeoutMs}ms`));
    }, timeoutMs).unref();
  }
  const signal = controller.signal;
  try {
    return await racePromiseWithAbortSignal(
      withPlaywrightSafeReadReconnect(
        { cdpUrl: opts.cdpUrl, cdpPolicy: opts.cdpPolicy, signal, engine: opts.engine },
        async (browser) => {
          signal.throwIfAborted();
          const contexts = opts.requireCompleteTargetList ? browser.contexts() : [];
          let publication = createDeferred<void>();
          const wake = () => publication.resolve();
          const observedPages = new Set<Page>();
          let nativeTargetsChanged = false;
          const onPageClosed = () => {
            nativeTargetsChanged = true;
            wake();
          };
          const observePage = (page: Page) => {
            if (!observedPages.has(page)) {
              observedPages.add(page);
              page.on("close", onPageClosed);
            }
          };
          const onPage = (page: Page) => {
            observePage(page);
            wake();
          };
          let disconnected = false;
          const onDisconnected = () => {
            disconnected = true;
            wake();
          };
          for (const context of contexts) {
            context.on("page", onPage);
            for (const page of context.pages()) {
              observePage(page);
            }
          }
          browser.on("disconnected", onDisconnected);
          signal.addEventListener("abort", wake, { once: true });
          try {
            const readNativeTargetIds = async () => {
              const session = browser.newBrowserCDPSession();
              let detaching: Promise<void> | undefined;
              const detach = () => {
                detaching ??= session.then((owned) => owned.detach()).catch(() => {});
              };
              const read = racePromiseWithAbortSignal(
                session.then((owned) => {
                  signal.throwIfAborted();
                  return owned.send("Target.getTargets");
                }),
                signal,
                ({ reason }) => reason,
              );
              signal.addEventListener("abort", detach, { once: true });
              if (signal.aborted) {
                detach();
              }
              try {
                const result = await read;
                signal.throwIfAborted();
                if (!Array.isArray(result.targetInfos)) {
                  throw new Error("Browser target enumeration was unavailable.");
                }
                return new Set(
                  result.targetInfos
                    .filter(
                      (info) =>
                        isSelectableCdpBrowserTarget(info) &&
                        !isBlockedTarget(opts.cdpUrl, info.targetId),
                    )
                    .map((info) => info.targetId),
                );
              } finally {
                signal.removeEventListener("abort", detach);
                detach();
              }
            };
            let nativeTargetIds = opts.requireCompleteTargetList
              ? await readNativeTargetIds()
              : undefined;
            for (;;) {
              publication = createDeferred<void>();
              signal.throwIfAborted();
              if (disconnected) {
                throw new Error("Browser disconnected during page enumeration.");
              }
              const pages = await getAllPages(browser);
              const candidatePages = pages.filter((page) => !isBlockedPageRef(opts.cdpUrl, page));
              const pageResults = await Promise.all(
                candidatePages.map(async (page) => {
                  let targetInfo: Awaited<ReturnType<typeof pageTargetInfo>>;
                  try {
                    targetInfo = await pageTargetInfo(page);
                  } catch (err) {
                    if (isRecoverablePlaywrightDisconnectError(err)) {
                      if (page.isClosed() && browser.isConnected()) {
                        return { status: "closed" as const };
                      }
                      throw err;
                    }
                    targetInfo = null;
                  }
                  if (!targetInfo) {
                    return { status: "unresolved" as const };
                  }
                  if (isBlockedTarget(opts.cdpUrl, targetInfo.targetId)) {
                    return { status: "blocked" as const };
                  }
                  return {
                    status: "available" as const,
                    page: {
                      targetId: targetInfo.targetId,
                      title: targetInfo.title,
                      url: page.url(),
                      type: "page" as const,
                    },
                  };
                }),
              );
              signal.throwIfAborted();
              if (disconnected) {
                throw new Error("Browser disconnected during page enumeration.");
              }
              if (
                nativeTargetIds &&
                (nativeTargetsChanged || pageResults.some((result) => result.status === "closed"))
              ) {
                nativeTargetsChanged = false;
                nativeTargetIds = await readNativeTargetIds();
              }
              const remainingTargetIds = nativeTargetIds ? new Set(nativeTargetIds) : undefined;
              const resolvedPages = pageResults.flatMap((result) =>
                result.status === "available" &&
                (!remainingTargetIds || remainingTargetIds.delete(result.page.targetId))
                  ? [result.page]
                  : [],
              );
              if (
                (opts.requireCompleteTargetList || resolvedPages.length === 0) &&
                pageResults.some((result) => result.status === "unresolved")
              ) {
                throw new Error("Playwright page target identities are temporarily unavailable.");
              }
              if (!remainingTargetIds?.size) {
                return resolvedPages;
              }
              await publication.promise;
            }
          } finally {
            for (const context of contexts) {
              context.off("page", onPage);
            }
            for (const page of observedPages) {
              page.off("close", onPageClosed);
            }
            browser.off("disconnected", onDisconnected);
            signal.removeEventListener("abort", wake);
          }
        },
      ),
      controller.signal,
      ({ reason }) => reason,
    );
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

export async function createPageViaPlaywright(
  opts: {
    cdpUrl: string;
    engine?: BrowserEngineId;
    url: string;
    cdpPolicy: SsrFPolicy;
    signal?: AbortSignal;
    assertCurrent?: () => void;
    isolatedContext?: true;
    headless?: true;
    muted?: boolean;
    timeoutMs?: number;
  } & BrowserNavigationPolicyOptions,
): Promise<PlaywrightOwnedPage> {
  const assertCurrent = () => {
    opts.signal?.throwIfAborted();
    opts.assertCurrent?.();
    opts.assertNavigationCurrent?.();
  };
  assertCurrent();
  const targetUrl = opts.url.trim() || "about:blank";
  const navigationPolicy = withBrowserNavigationPolicy(opts.ssrfPolicy, {
    browserProxyMode: opts.browserProxyMode,
    assertNavigationCurrent: opts.assertNavigationCurrent,
    standingSsrfPolicy: opts.standingSsrfPolicy,
    allowOperatorPages: opts.allowOperatorPages,
  });
  await assertBrowserNavigationAllowed({
    url: targetUrl,
    ...navigationPolicy,
    signal: opts.signal,
  });
  assertCurrent();
  const { browser, engine, headless } = await connectBrowser(
    opts.cdpUrl,
    opts.cdpPolicy,
    undefined,
    opts.engine,
  );
  assertCurrent();
  const adapter = resolveBrowserEngine(engine);
  if (
    adapter.maxPagesPerConnection !== undefined &&
    (await getAllPages(browser)).length >= adapter.maxPagesPerConnection
  ) {
    throw new Error(
      `${adapter.descriptor.label} supports ${adapter.maxPagesPerConnection} page per connection. Navigate the existing tab, or close it before opening another.`,
    );
  }
  assertCurrent();
  const context = opts.isolatedContext
    ? await browser.newContext({ acceptDownloads: false })
    : (browser.contexts()[0] ?? (await browser.newContext()));
  let page: Page | undefined;
  const close = async () => {
    if (opts.isolatedContext) {
      await context.close();
    } else if (adapter.closePageClosesConnection) {
      await closeConnectionScopedPageBrowser(opts.cdpUrl, browser);
    } else {
      await page?.close();
    }
  };
  let abortCleanup: Promise<void> | undefined;
  const onAbort = () => {
    abortCleanup = close().catch(() => {});
  };
  let navigationClosedBlockedTarget = false;
  try {
    assertCurrent();
    ensureContextState(context);
    if (headless || opts.headless) {
      await guardHeadlessContexts([context]);
      assertCurrent();
    }
    page = await context.newPage();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    assertCurrent();
    ensurePageState(page);
    clearBlockedPageRef(opts.cdpUrl, page);
    const createdTargetId = (await pageTargetInfo(page).catch(() => null))?.targetId ?? null;
    assertCurrent();
    clearBlockedTarget(opts.cdpUrl, createdTargetId ?? undefined);

    if (opts.muted !== undefined && createdTargetId) {
      await prepareTabAudio(page, { cdpUrl: opts.cdpUrl, targetId: createdTargetId }, opts.muted);
      opts.signal?.throwIfAborted();
    }
    if (targetUrl !== "about:blank") {
      let response: Response | null = null;
      try {
        response = await gotoPageWithNavigationGuard({
          cdpUrl: opts.cdpUrl,
          page,
          url: targetUrl,
          timeoutMs: resolveBrowserNavigationTimeoutMs(
            opts.timeoutMs ??
              resolveTimeoutMs(
                "plugin.browser.client.open-tab",
                DEFAULT_OPEN_NAVIGATION_TIMEOUT_MS,
              ),
          ),
          ...navigationPolicy,
          targetId: createdTargetId ?? undefined,
          assertPageCurrent: assertCurrent,
        });
      } catch (error) {
        navigationClosedBlockedTarget = isPolicyDenyNavigationError(error);
        if (
          !(error instanceof getPlaywrightCore().errors.TimeoutError) ||
          page.isClosed() ||
          page.url() === "about:blank"
        ) {
          throw error;
        }
      }
      assertCurrent();
      await assertPageNavigationCompletedSafely({
        cdpUrl: opts.cdpUrl,
        page,
        response,
        ...navigationPolicy,
        targetId: createdTargetId ?? undefined,
      });
    }

    const tid = createdTargetId ?? (await pageTargetInfo(page).catch(() => null))?.targetId ?? null;
    assertCurrent();
    if (!tid) {
      throw new Error("Failed to get targetId for new page");
    }
    const title = await page.title().catch(() => "");
    assertCurrent();
    const retainedPage = page;
    return {
      targetId: tid,
      title,
      url: page.url(),
      type: "page",
      close,
      isCurrent: () =>
        browser.isConnected() && !retainedPage.isClosed() && context.pages().includes(retainedPage),
    };
  } catch (error) {
    if (opts.isolatedContext || !navigationClosedBlockedTarget) {
      await (abortCleanup ?? close().catch(() => {}));
    }
    opts.signal?.throwIfAborted();
    throw error;
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

export async function closePageByTargetIdViaPlaywright(opts: {
  cdpUrl: string;
  targetId: string;
  cdpPolicy: SsrFPolicy;
  signal?: AbortSignal;
}): Promise<void> {
  const page = await getPageForTargetId(opts);
  await closeResolvedPageViaPlaywright(page, opts);
}

export async function closeResolvedPageViaPlaywright(
  page: Page,
  opts: {
    cdpUrl: string;
    targetId?: string;
    signal?: AbortSignal;
    assertCurrent?: () => void | Promise<void>;
  },
): Promise<void> {
  opts.signal?.throwIfAborted();
  let targetId = opts.targetId;
  if (!targetId && (await readBrowserDashboardTabs()).length > 0) {
    targetId = (await pageTargetInfo(page))?.targetId;
    opts.signal?.throwIfAborted();
  }
  await dispatchBrowserTabClose(
    targetId,
    undefined,
    async () => {
      opts.signal?.throwIfAborted();
      if (pageCloseClosesConnection(page)) {
        const browser = page.context().browser();
        if (browser) {
          await closeConnectionScopedPageBrowser(opts.cdpUrl, browser);
        }
      } else {
        await page.close();
      }
    },
    { assertCurrent: opts.assertCurrent },
  );
}

export async function focusPageByTargetIdViaPlaywright(opts: {
  cdpUrl: string;
  targetId: string;
  cdpPolicy: SsrFPolicy;
  signal?: AbortSignal;
  assertCurrent?: () => void | Promise<void>;
}): Promise<void> {
  const page = await getPageForTargetId(opts);
  const assertion = opts.assertCurrent?.();
  if (assertion) {
    await assertion;
  }
  opts.signal?.throwIfAborted();
  await page.bringToFront();
}
