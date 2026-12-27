import { randomUUID } from "node:crypto";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import type { Browser, BrowserContext, CDPSession, Page } from "playwright-core";
import { PLAYWRIGHT_TARGET_INFO_TIMEOUT_MS } from "./cdp-timeouts.js";

type PageTargetInfo = { targetId: string; title: string };

const targetInfoReads = new WeakMap<Page, Promise<PageTargetInfo | null>>();
const pageTargetIds = new WeakMap<Page, string>();

const connectionNamespaces = new WeakMap<BrowserContext, string>();
const connectionClosingContexts = new WeakSet<BrowserContext>();

export function markConnectionScopedBrowser(
  browser: Browser,
  closePageClosesConnection: boolean,
): void {
  const namespace = randomUUID();
  for (const context of browser.contexts()) {
    connectionNamespaces.set(context, namespace);
    if (closePageClosesConnection) {
      connectionClosingContexts.add(context);
    }
  }
}

export function isConnectionScopedPage(page: Page): boolean {
  return connectionNamespaces.has(page.context());
}

export function pageCloseClosesConnection(page: Page): boolean {
  return connectionClosingContexts.has(page.context());
}

export function isConnectionScopedTargetId(targetId: string | undefined): boolean {
  return targetId?.startsWith("connection:") === true;
}

async function readPageTargetInfo(page: Page): Promise<PageTargetInfo | null> {
  let session: CDPSession | undefined;
  let timedOut = false;
  let detachStarted = false;
  const detach = () => {
    if (!session || detachStarted) {
      return;
    }
    detachStarted = true;
    void session.detach().catch(() => {});
  };
  return await raceWithTimeout(
    async () => {
      session = await page.context().newCDPSession(page);
      if (timedOut) {
        detach();
        return null;
      }
      try {
        const { targetInfo } = await session.send("Target.getTargetInfo");
        const targetId = normalizeOptionalString(targetInfo.targetId) ?? "";
        if (!targetId) {
          return null;
        }
        const namespace = connectionNamespaces.get(page.context());
        const scopedTargetId = namespace ? `connection:${namespace}:${targetId}` : targetId;
        pageTargetIds.set(page, scopedTargetId);
        return { targetId: scopedTargetId, title: targetInfo.title };
      } finally {
        detach();
      }
    },
    resolveTimeoutMs("plugin.browser.cdp.target-info", PLAYWRIGHT_TARGET_INFO_TIMEOUT_MS),
    () => {
      timedOut = true;
      detach();
      return null;
    },
    { ref: false },
  );
}

export function pageTargetInfo(page: Page): Promise<PageTargetInfo | null> {
  const existing = targetInfoReads.get(page);
  if (existing) {
    return existing;
  }
  const pending = readPageTargetInfo(page);
  targetInfoReads.set(page, pending);
  const evict = () => {
    targetInfoReads.delete(page);
  };
  void pending.then(evict, evict);
  return pending;
}

export async function pageTargetId(page: Page): Promise<string | null> {
  return cachedPageTargetId(page) ?? (await pageTargetInfo(page))?.targetId ?? null;
}

export function cachedPageTargetId(page: Page) {
  return pageTargetIds.get(page);
}
