import { randomUUID } from "node:crypto";
import { filterStringRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { Page } from "playwright-core";
import { omitChromeProxyEnv } from "./browser-proxy-mode.js";
import type { BrowserNavigationPolicyOptions } from "./navigation-guard.js";
import {
  PrivateSignInHandbackError,
  type PrivateBrowserPage,
  type PrivateSignInWindow,
} from "./operator-control.js";
import { getPlaywrightCore } from "./playwright-core.runtime.js";
import { gotoPageWithNavigationGuard } from "./pw-session-navigation.js";
import { readDocumentIdentitiesForPage, withPageScopedCdpClient } from "./pw-session.page-cdp.js";

export async function openPrivateSignIn(params: {
  executablePath: string;
  noSandbox: boolean;
  source: Page;
  cdpUrl: string;
  url: URL;
  timeoutMs: number;
  signal: AbortSignal;
  policy: BrowserNavigationPolicyOptions;
}): Promise<PrivateSignInWindow> {
  params.signal.throwIfAborted();
  const start = params.url;
  const browser = await getPlaywrightCore().chromium.launch({
    executablePath: params.executablePath,
    headless: true,
    chromiumSandbox: !params.noSandbox,
    env: filterStringRecord(omitChromeProxyEnv(process.env)),
    args: ["--no-proxy-server"],
  });
  const closed = new AbortController();
  const close = () => {
    closed.abort();
    void browser.close().catch(() => {});
  };
  const detached = () => {
    closed.abort();
    params.source.off("close", close);
    params.signal.removeEventListener("abort", close);
  };
  browser.once("disconnected", detached);
  params.signal.addEventListener("abort", close, { once: true });
  params.source.once("close", close);
  const navigate = async (page: Page, url: string) => {
    await gotoPageWithNavigationGuard({
      page,
      url,
      cdpUrl: params.cdpUrl,
      timeoutMs: params.timeoutMs,
      signal: closed.signal,
      ...params.policy,
    });
    closed.signal.throwIfAborted();
  };
  const view = (page: Page): PrivateBrowserPage => ({
    id: `private-sign-in-${randomUUID()}`,
    page,
    signal: closed.signal,
  });
  try {
    params.signal.throwIfAborted();
    if (params.source.isClosed()) {
      throw new Error("The working tab was closed.");
    }
    const viewport =
      params.source.viewportSize() ??
      (await withPageScopedCdpClient({
        page: params.source,
        signal: closed.signal,
        timeoutMs: params.timeoutMs,
        fn: async (send) => {
          const { cssLayoutViewport } = await send("Page.getLayoutMetrics");
          return { width: cssLayoutViewport.clientWidth, height: cssLayoutViewport.clientHeight };
        },
      }));
    const options = { acceptDownloads: false, serviceWorkers: "block" as const, viewport };
    const context = await browser.newContext(options);
    const page = await context.newPage();
    await navigate(page, start.href);
    const form = view(page);
    let preview: { view: PrivateBrowserPage; documentId: string; url: string } | undefined;
    const identify = (candidate: Page) =>
      readDocumentIdentitiesForPage(candidate, params.timeoutMs, closed.signal);
    return {
      get view() {
        return preview?.view ?? form;
      },
      get reviewing() {
        return preview !== undefined;
      },
      close,
      review: async () => {
        const landing = new URL(page.url());
        if (landing.origin !== start.origin) {
          throw new PrivateSignInHandbackError("originalSite");
        }
        if (await page.locator('input[type="password"]:visible').count()) {
          throw new PrivateSignInHandbackError("incomplete");
        }
        const cookies = (await context.cookies([start.href, landing.href])).filter(
          (cookie) => cookie.httpOnly,
        );
        if (!cookies.length) {
          throw new PrivateSignInHandbackError("noSession");
        }
        const next = await browser.newContext({ ...options, viewport: page.viewportSize() });
        try {
          await next.addCookies(cookies);
          const signedIn = await next.newPage();
          await navigate(signedIn, start.href);
          const document = await identify(signedIn);
          if (
            !document.mainFrame ||
            !document.url ||
            new URL(document.url).origin !== start.origin ||
            (await signedIn.locator('input[type="password"]:visible').count())
          ) {
            throw new PrivateSignInHandbackError("restore");
          }
          preview = { view: view(signedIn), documentId: document.mainFrame, url: document.url };
        } catch (error) {
          await next.close().catch(() => {});
          throw error;
        }
      },
      resume: async () => {
        await preview?.view.page.context().close();
        preview = undefined;
      },
      confirm: async () => {
        if (!preview || preview.view.page.isClosed()) {
          throw new PrivateSignInHandbackError("changed");
        }
        const candidate = preview.view.page;
        const document = await identify(candidate);
        if (
          document.mainFrame !== preview.documentId ||
          document.url !== preview.url ||
          (await candidate.locator('input[type="password"]:visible').count())
        ) {
          throw new PrivateSignInHandbackError("changed");
        }
        await context.close();
        return preview.view;
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
