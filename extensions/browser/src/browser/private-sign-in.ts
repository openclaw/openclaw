import { randomUUID } from "node:crypto";
import { filterStringRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { Page } from "playwright-core";
import { omitChromeProxyEnv } from "./browser-proxy-mode.js";
import type { BrowserNavigationPolicyOptions } from "./navigation-guard.js";
import { getPlaywrightCore } from "./playwright-core.runtime.js";
import { ensureContextState } from "./pw-session-connection.js";
import { gotoPageWithNavigationGuard } from "./pw-session-navigation.js";
import { withPageScopedCdpClient } from "./pw-session.page-cdp.js";

export type PrivateBrowserPage = {
  id: string;
  page: Page;
  signal: AbortSignal;
};
export type PrivateSignIn = {
  sourceTargetId: string;
  privateTargetId: string;
  view?: PrivateBrowserPage;
  close: () => void;
  finish?: () => Promise<PrivateBrowserPage>;
};

export async function openPrivateSignIn(params: {
  executablePath: string;
  noSandbox: boolean;
  source: Page;
  cdpUrl: string;
  url: string;
  timeoutMs: number;
  signal: AbortSignal;
  policy: BrowserNavigationPolicyOptions;
}): Promise<{
  view: PrivateBrowserPage;
  finish: () => Promise<PrivateBrowserPage>;
  close: () => void;
}> {
  params.signal.throwIfAborted();
  const start = new URL(params.url);
  if (
    start.username ||
    start.password ||
    (start.protocol !== "https:" &&
      !(start.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(start.hostname)))
  ) {
    throw new Error("Open the secure sign-in page first.");
  }
  const sourceContext = params.source.context();
  const observations = ensureContextState(sourceContext);
  if (observations.traceActive) {
    await sourceContext.tracing.stop();
    observations.traceActive = false;
  }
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
    id: randomUUID(),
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
    await navigate(page, params.url);
    return {
      view: view(page),
      close,
      finish: async () => {
        const landing = new URL(page.url());
        if (landing.origin !== start.origin) {
          throw new Error("Return to the site you started from before handing it back.");
        }
        const cookies = (await context.cookies([start.href, landing.href])).filter(
          (cookie) => cookie.httpOnly,
        );
        if (!cookies.length || (await page.locator('input[type="password"]:visible').count())) {
          throw new Error(
            "Finish signing in before handing this page back. This site must support a cookie-based sign-in.",
          );
        }
        const next = await browser.newContext({ ...options, viewport: page.viewportSize() });
        try {
          await next.addCookies(cookies);
          const signedIn = await next.newPage();
          await navigate(signedIn, start.href);
          if (
            new URL(signedIn.url()).origin !== landing.origin ||
            (await signedIn.locator('input[type="password"]:visible').count())
          ) {
            throw new Error("This site couldn’t keep you signed in.");
          }
          await context.close();
          return view(signedIn);
        } catch (error) {
          await next.close().catch(() => {});
          throw error;
        }
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
