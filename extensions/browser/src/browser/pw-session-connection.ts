import { materializeErrorStack } from "openclaw/plugin-sdk/error-runtime";
import { sleepWithAbort } from "openclaw/plugin-sdk/retry-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/security-runtime";
import type { SsrFPolicy } from "openclaw/plugin-sdk/security-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import type { Browser, BrowserContext, Page } from "playwright-core";
import {
  resolveBridgeDownloadReader,
  type BridgeDownloadReader,
} from "./bridge-download-registry.js";
import { cdpNetworkLogs } from "./cdp-network-log.js";
import { withManagedProxyForCdpUrl, withNoProxyForCdpUrl } from "./cdp-proxy-bypass.js";
import {
  assertCdpEndpointAllowed,
  getHeadersWithAuth,
  isLoopbackHost,
  isWebSocketUrl,
  redactCdpErrorText,
  stripCdpUrlCredentials,
  type CdpEndpointPin,
} from "./cdp.helpers.js";
import { getChromeWebSocketEndpoint } from "./chrome.js";
import { isExtensionRelayCdpUrl } from "./config.js";
import { resolveBrowserEngine } from "./engines/registry.js";
import type { BrowserEngineId } from "./engines/types.js";
import { BrowserTabNotFoundError } from "./errors.js";
import type { RelayOperationReference } from "./extension-relay/owner-client.js";
import {
  connectRelayBrowser,
  closeRelayOperationConnection,
} from "./extension-relay/owner-playwright.js";
import { getBorrowedRelayCdpAccess } from "./extension-relay/relay-access.js";
import { connectOverCdpTransport, UnresponsiveCdpTargetError } from "./pw-session-cdp-transport.js";
import {
  blockedPageRefsByCdpUrl,
  blockedTargetsByCdpUrl,
  cachedByCdpUrl,
  closeConnectionPromises,
  connectingByCdpUrl,
  contextStates,
  observedContexts,
  PLAYWRIGHT_CONNECTION_CLOSE_TIMEOUT_MS,
  type ConnectedBrowser,
  type ContextState,
  type PlaywrightConnectionRetirement,
} from "./pw-session-contracts.js";
import { prepareMeetPlaybackObservation } from "./pw-session-meet-playback.js";
import {
  isConnectionScopedTargetId,
  markConnectionScopedBrowser,
  pageTargetId,
} from "./pw-session-page-target.js";
import {
  bindRoleRefsTarget,
  ensurePageState,
  normalizeCdpUrl,
  targetKey,
} from "./pw-session-state.js";
import {
  guardHeadlessContexts,
  isHeadlessChromium,
  refuseHeadlessPasskeyDialogs,
} from "./pw-session-webauthn.js";
import { detachTabAudio, restoreTabAudio } from "./pw-tab-audio.js";

export { pageTargetInfo } from "./pw-session-page-target.js";

export function hasCachedPlaywrightBrowserConnection(cdpUrl: string): boolean {
  return cachedByCdpUrl.has(normalizeCdpUrl(cdpUrl));
}

export function isRecoverablePlaywrightDisconnectError(err: unknown): boolean {
  const message = formatErrorMessage(err).toLowerCase();
  return (
    message.includes("target page, context or browser has been closed") ||
    message.includes("browser has been closed") ||
    message.includes("browser disconnected") ||
    message.includes("target closed") ||
    message.includes("connection closed") ||
    message.includes("websocket closed") ||
    message.includes("cdp socket closed")
  );
}

function isRecoverableStalePageSelectionError(err: unknown, reusedCachedBrowser: boolean): boolean {
  if (!reusedCachedBrowser) {
    return false;
  }
  if (
    err instanceof Error &&
    err.message.includes("No pages available in the connected browser.")
  ) {
    return true;
  }
  if (err instanceof BrowserTabNotFoundError) {
    return true;
  }
  const message = err instanceof Error ? err.message : formatErrorMessage(err);
  return message.toLowerCase().includes("tab not found");
}

export function isBlockedTarget(cdpUrl: string, targetId?: string): boolean {
  const normalizedTargetId = normalizeOptionalString(targetId) ?? "";
  if (!normalizedTargetId) {
    return false;
  }
  return blockedTargetsByCdpUrl.has(targetKey(cdpUrl, normalizedTargetId));
}

export function markTargetBlocked(cdpUrl: string, targetId?: string): void {
  const normalizedTargetId = normalizeOptionalString(targetId) ?? "";
  if (!normalizedTargetId) {
    return;
  }
  blockedTargetsByCdpUrl.add(targetKey(cdpUrl, normalizedTargetId));
}

export function clearBlockedTarget(cdpUrl: string, targetId?: string): void {
  const normalizedTargetId = normalizeOptionalString(targetId) ?? "";
  if (!normalizedTargetId) {
    return;
  }
  blockedTargetsByCdpUrl.delete(targetKey(cdpUrl, normalizedTargetId));
}

export function clearBlockedTargetsForCdpUrl(cdpUrl?: string): void {
  if (!cdpUrl) {
    blockedTargetsByCdpUrl.clear();
    return;
  }
  const prefix = `${normalizeCdpUrl(cdpUrl)}::`;
  for (const key of blockedTargetsByCdpUrl) {
    if (key.startsWith(prefix)) {
      blockedTargetsByCdpUrl.delete(key);
    }
  }
}

function blockedPageRefsForCdpUrl(cdpUrl: string): WeakSet<Page> {
  const normalized = normalizeCdpUrl(cdpUrl);
  const existing = blockedPageRefsByCdpUrl.get(normalized);
  if (existing) {
    return existing;
  }
  const created = new WeakSet<Page>();
  blockedPageRefsByCdpUrl.set(normalized, created);
  return created;
}

export function isBlockedPageRef(cdpUrl: string, page: Page): boolean {
  return blockedPageRefsByCdpUrl.get(normalizeCdpUrl(cdpUrl))?.has(page) ?? false;
}

export function markPageRefBlocked(cdpUrl: string, page: Page): void {
  blockedPageRefsForCdpUrl(cdpUrl).add(page);
}

export function clearBlockedPageRefsForCdpUrl(cdpUrl?: string): void {
  if (!cdpUrl) {
    blockedPageRefsByCdpUrl.clear();
    return;
  }
  blockedPageRefsByCdpUrl.delete(normalizeCdpUrl(cdpUrl));
}

export function clearBlockedPageRef(cdpUrl: string, page: Page): void {
  blockedPageRefsByCdpUrl.get(normalizeCdpUrl(cdpUrl))?.delete(page);
}

function takeCachedPlaywrightBrowserConnection(cdpUrl: string): ConnectedBrowser | null {
  const normalized = normalizeCdpUrl(cdpUrl);
  const cur = cachedByCdpUrl.get(normalized);
  cachedByCdpUrl.delete(normalized);
  connectingByCdpUrl.delete(normalized);
  if (!cur) {
    return null;
  }
  if (cur.onDisconnected) {
    cur.browser.off("disconnected", cur.onDisconnected);
  }
  return cur;
}

class BlockedBrowserTargetError extends Error {
  constructor() {
    super("Browser target is unavailable after SSRF policy blocked its navigation.");
    this.name = "BlockedBrowserTargetError";
  }
}

async function closeTrackedPlaywrightConnection(connection: ConnectedBrowser): Promise<void> {
  const existing = closeConnectionPromises.get(connection);
  if (existing) {
    return await existing;
  }
  const closing = connection.browser.close();
  closeConnectionPromises.set(connection, closing);
  try {
    return await closing;
  } catch (error) {
    materializeErrorStack(error);
    throw error;
  }
}

async function withPlaywrightCloseTimeout(task: Promise<void>): Promise<void> {
  await raceWithTimeout(
    task,
    PLAYWRIGHT_CONNECTION_CLOSE_TIMEOUT_MS,
    () => {
      throw new Error("Playwright adapter disconnect timed out.");
    },
    { ref: false },
  );
}

export function retirePlaywrightBrowserConnectionExact(opts: {
  cdpUrl: string;
}): PlaywrightConnectionRetirement {
  const normalized = normalizeCdpUrl(opts.cdpUrl);
  detachTabAudio(normalized, "stop");
  clearBlockedTargetsForCdpUrl(normalized);
  clearBlockedPageRefsForCdpUrl(normalized);
  const connections = new Map<ConnectedBrowser, Promise<void>>();
  const closing: Promise<void>[] = [];
  let retired = false;
  const captureConnection = (connection: ConnectedBrowser) => {
    let task = connections.get(connection);
    if (!task) {
      task = closeTrackedPlaywrightConnection(connection);
      connections.set(connection, task);
      closing.push(task);
      void task.catch(() => {});
    }
    return task;
  };
  const capture = () => {
    const pending = connectingByCdpUrl.get(normalized);
    const cached = takeCachedPlaywrightBrowserConnection(normalized);
    if (cached) {
      void captureConnection(cached);
    }
    if (pending) {
      const task = pending.then(captureConnection, () => {});
      closing.push(task);
      void task.catch(() => {});
    }
    const captured = Boolean(pending || cached);
    retired ||= captured;
    return captured;
  };
  capture();
  return {
    get retired() {
      return retired;
    },
    refresh: capture,
    close: async () => {
      await withPlaywrightCloseTimeout(
        Promise.allSettled(closing).then((results) => {
          const failed = results.find((result) => result.status === "rejected");
          if (failed?.status === "rejected") {
            throw failed.reason;
          }
        }),
      );
    },
  };
}

export function evictStalePlaywrightBrowserConnection(
  cdpUrl: string,
  expectedBrowser?: Browser,
): void {
  const current = cachedByCdpUrl.get(normalizeCdpUrl(cdpUrl));
  if (expectedBrowser && current?.browser !== expectedBrowser) {
    return;
  }
  const cur = takeCachedPlaywrightBrowserConnection(cdpUrl);
  if (cur) {
    detachTabAudio(normalizeCdpUrl(cdpUrl), "reconnect");
    void closeTrackedPlaywrightConnection(cur).catch(() => {});
  }
}

export async function closeConnectionScopedPageBrowser(
  cdpUrl: string,
  browser: Browser,
): Promise<void> {
  const current = cachedByCdpUrl.get(normalizeCdpUrl(cdpUrl));
  if (current?.browser === browser) {
    clearBlockedTargetsForCdpUrl(cdpUrl);
    clearBlockedPageRefsForCdpUrl(cdpUrl);
    const owned = takeCachedPlaywrightBrowserConnection(cdpUrl);
    if (owned) {
      await withPlaywrightCloseTimeout(closeTrackedPlaywrightConnection(owned));
    }
    return;
  }
  if (browser.isConnected()) {
    await withPlaywrightCloseTimeout(browser.close());
  }
}

function hasBlockedTargetsForCdpUrl(cdpUrl: string): boolean {
  const prefix = `${normalizeCdpUrl(cdpUrl)}::`;
  for (const key of blockedTargetsByCdpUrl) {
    if (key.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

function observeContext(context: BrowserContext, takeDownload?: BridgeDownloadReader) {
  if (observedContexts.has(context)) {
    return;
  }
  observedContexts.add(context);
  ensureContextState(context);

  const observePage = (page: Page) => {
    ensurePageState(page).takeDownload = takeDownload;
  };
  for (const page of context.pages()) {
    observePage(page);
  }
  context.on("page", observePage);
}

export function ensureContextState(context: BrowserContext): ContextState {
  const existing = contextStates.get(context);
  if (existing) {
    return existing;
  }
  const state: ContextState = { traceActive: false };
  contextStates.set(context, state);
  return state;
}

function observeBrowser(browser: Browser, takeDownload?: BridgeDownloadReader) {
  for (const context of browser.contexts()) {
    observeContext(context, takeDownload);
  }
}

export async function connectBrowser(
  cdpUrl: string,
  cdpPolicy: SsrFPolicy,
  relayReference?: RelayOperationReference,
  engine?: BrowserEngineId,
): Promise<ConnectedBrowser> {
  const normalized = normalizeCdpUrl(cdpUrl);
  const relay = getBorrowedRelayCdpAccess(normalized);
  if (relayReference) {
    if (!relay) {
      throw new Error("Captured relay connection is unavailable");
    }
    const browser = await connectRelayBrowser(relay, normalized, relayReference);
    observeBrowser(browser);
    return { browser };
  }
  const cached = cachedByCdpUrl.get(normalized);
  if (cached) {
    if (engine && (cached.engine ?? "chromium") !== engine) {
      throw new Error("Browser engine changed; stop this profile before connecting again.");
    }
    return cached;
  }
  const configuredPin = await assertCdpEndpointAllowed(normalized, cdpPolicy);
  const connectedDuringPolicyCheck = cachedByCdpUrl.get(normalized);
  if (connectedDuringPolicyCheck) {
    return connectedDuringPolicyCheck;
  }
  const connecting = connectingByCdpUrl.get(normalized);
  if (connecting) {
    return await connecting;
  }

  const connectWithRetry = async (): Promise<ConnectedBrowser> => {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const timeout = 5000 + attempt * 2000;
        let endpointDiscoveryError: unknown;
        const resolvedEndpoint = relay
          ? null
          : await getChromeWebSocketEndpoint(normalized, timeout, cdpPolicy).catch(
              (err: unknown) => {
                endpointDiscoveryError = err;
                return null;
              },
            );
        const hasUrlCredentials = stripCdpUrlCredentials(normalized) !== normalized;
        const configuredIsWebSocket = isWebSocketUrl(normalized);
        if (!relay && !resolvedEndpoint && !configuredIsWebSocket) {
          if (hasUrlCredentials) {
            throw new Error(
              "Authenticated CDP HTTP endpoint did not expose a usable WebSocket URL.",
            );
          }
          const detail = endpointDiscoveryError
            ? ` Reason: ${redactCdpErrorText(formatErrorMessage(endpointDiscoveryError))}`
            : "";
          throw new Error(`Guarded CDP endpoint did not expose a usable WebSocket URL.${detail}`);
        }
        const normalizedCdpHostname = new URL(normalized).hostname;
        const needsPinnedDependencyConnect =
          Boolean(configuredPin?.lookup) && !isLoopbackHost(normalizedCdpHostname);
        const endpointUrl = resolvedEndpoint?.url ?? normalized;
        const endpointLookup =
          resolvedEndpoint?.lookup ??
          (needsPinnedDependencyConnect ? configuredPin?.lookup : undefined);
        const connectEndpoint = async (target: string, lookup?: CdpEndpointPin["lookup"]) => {
          const headers = getHeadersWithAuth(target);
          const connectionUrl = stripCdpUrlCredentials(target);
          return await withManagedProxyForCdpUrl(connectionUrl, () =>
            withNoProxyForCdpUrl(connectionUrl, async () => {
              return await connectOverCdpTransport(connectionUrl, {
                timeout,
                headers,
                lookup,
                ...(engine ? { engine } : {}),
                noDefaults: isExtensionRelayCdpUrl(normalized),
              });
            }),
          );
        };
        let browser: Browser;
        try {
          browser = relay
            ? await connectRelayBrowser(relay, normalized)
            : await connectEndpoint(endpointUrl, endpointLookup);
          if (relay && getBorrowedRelayCdpAccess(normalized) !== relay) {
            await browser.close();
            throw new Error("Relay connection was superseded");
          }
        } catch (err) {
          if (
            err instanceof UnresponsiveCdpTargetError ||
            !configuredIsWebSocket ||
            endpointUrl === normalized
          ) {
            throw err;
          }
          browser = await connectEndpoint(normalized, configuredPin?.lookup);
        }
        let disconnected = false;
        const onDisconnected = () => {
          disconnected = true;
          const current = cachedByCdpUrl.get(normalized);
          if (current?.browser === browser) {
            cachedByCdpUrl.delete(normalized);
          }
        };
        browser.on("disconnected", onDisconnected);
        const engineAdapter = resolveBrowserEngine(engine);
        if (engineAdapter.descriptor.sessionScope === "connection") {
          markConnectionScopedBrowser(browser, engineAdapter.closePageClosesConnection === true);
        }
        const headless =
          !relay && engineAdapter.descriptor.id === "chromium"
            ? await isHeadlessChromium(browser)
            : false;
        observeBrowser(browser, resolveBridgeDownloadReader(normalized));
        if (headless) {
          await guardHeadlessContexts(browser.contexts());
        }
        await restoreTabAudio(browser, normalized);
        if (disconnected) {
          browser.off("disconnected", onDisconnected);
          throw new Error("Browser disconnected while connecting.");
        }
        const connected: ConnectedBrowser = {
          browser,
          onDisconnected,
          engine,
          headless,
        };
        if (connectingByCdpUrl.get(normalized) === pending) {
          cachedByCdpUrl.set(normalized, connected);
        }
        return connected;
      } catch (err) {
        lastErr = err;
        if (relay) {
          break;
        }
        const errMsg = formatErrorMessage(err);
        if (err instanceof UnresponsiveCdpTargetError || errMsg.includes("rate limit")) {
          break;
        }
        await sleepWithAbort(250 + attempt * 250);
      }
    }
    const message = lastErr ? formatErrorMessage(lastErr) : "CDP connect failed";
    throw new Error(redactCdpErrorText(message));
  };

  const pending = connectWithRetry().finally(() => {
    if (connectingByCdpUrl.get(normalized) === pending) {
      connectingByCdpUrl.delete(normalized);
    }
  });
  connectingByCdpUrl.set(normalized, pending);

  return await pending;
}

export async function getAllPages(browser: Browser): Promise<Page[]> {
  return browser.contexts().flatMap((context) => context.pages());
}

async function getAccessiblePages(opts: {
  browser: Browser;
  cdpUrl: string;
  pages: Page[];
}): Promise<Array<{ page: Page; targetId: string | null }>> {
  const accessible: Array<{ page: Page; targetId: string | null }> = [];
  const candidates = await Promise.all(
    opts.pages.map(async (page) => {
      if (isBlockedPageRef(opts.cdpUrl, page)) {
        return { page, targetId: null };
      }
      ensurePageState(page);
      const targetId = await pageTargetId(page).catch(() => null);
      return { page, targetId };
    }),
  );
  for (const { page, targetId } of candidates) {
    if (
      isBlockedPageRef(opts.cdpUrl, page) ||
      (targetId ? isBlockedTarget(opts.cdpUrl, targetId) : hasBlockedTargetsForCdpUrl(opts.cdpUrl))
    ) {
      continue;
    }
    bindRoleRefsTarget(page, opts.cdpUrl, targetId);
    const log = cdpNetworkLogs.get(opts.browser);
    if (log && targetId) {
      ensurePageState(page).readNetworkRequests = (clear) => log.read(targetId, clear);
    }
    accessible.push({ page, targetId });
  }
  return accessible;
}

async function getPageForTargetIdOnce(opts: {
  cdpUrl: string;
  cdpPolicy: SsrFPolicy;
  targetId?: string;
  relayReference?: RelayOperationReference;
}): Promise<Page> {
  if (opts.targetId && isBlockedTarget(opts.cdpUrl, opts.targetId)) {
    throw new BlockedBrowserTargetError();
  }
  const { browser, headless, engine } = await connectBrowser(
    opts.cdpUrl,
    opts.cdpPolicy,
    opts.relayReference,
  );
  const pages = await getAllPages(browser);
  if (!pages.length) {
    throw new Error("No pages available in the connected browser.");
  }

  const accessible = await getAccessiblePages({
    browser,
    cdpUrl: opts.cdpUrl,
    pages,
  });
  if (!accessible.length) {
    throw new BlockedBrowserTargetError();
  }
  const found = opts.targetId
    ? accessible.find((entry) => entry.targetId === opts.targetId)
    : accessible[0];
  if (found) {
    bindRoleRefsTarget(found.page, opts.cdpUrl, found.targetId);
    if (!engine || engine === "chromium") {
      await prepareMeetPlaybackObservation(found.page);
    }
    if (headless) {
      void refuseHeadlessPasskeyDialogs(found.page.context());
    }
    return found.page;
  }
  throw new BrowserTabNotFoundError();
}

export async function getPageForTargetId(opts: {
  cdpUrl: string;
  cdpPolicy: SsrFPolicy;
  targetId?: string;
  relayReference?: RelayOperationReference;
}): Promise<Page> {
  const cachedBrowser = cachedByCdpUrl.get(normalizeCdpUrl(opts.cdpUrl))?.browser;
  if (isConnectionScopedTargetId(opts.targetId) && !cachedBrowser) {
    throw new Error(
      "Browser session was lost. Open a new page and take a new snapshot; previous targets and refs are invalid.",
    );
  }
  try {
    return await getPageForTargetIdOnce(opts);
  } catch (err) {
    if (
      isConnectionScopedTargetId(opts.targetId) ||
      !isRecoverableStalePageSelectionError(err, Boolean(cachedBrowser))
    ) {
      throw err;
    }
    if (opts.relayReference) {
      await closeRelayOperationConnection(opts.relayReference);
    } else {
      evictStalePlaywrightBrowserConnection(opts.cdpUrl, cachedBrowser);
    }
    return await getPageForTargetIdOnce(opts);
  }
}
