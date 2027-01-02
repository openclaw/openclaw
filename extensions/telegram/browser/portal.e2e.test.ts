import { once } from "node:events";
import type { RequestListener } from "node:http";
import { createServer } from "node:https";
import { PROXY_FIXTURE_CERTIFICATE, PROXY_FIXTURE_KEY } from "openclaw/plugin-sdk/test-env";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import { renderTelegramMiniAppPage } from "../src/miniapp/page.js";

const viewer = "https://gateway.example/portal";
const portalUrl = "https://preview.example/app?openclaw_portal=fixture";
let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

const modes = [
  "stalled",
  "aborted",
  "denied",
  "healthy",
  "reset HEAD",
  "pending HEAD",
  "expired",
  "closed",
];

it.each(modes)("keeps Portal recovery usable on a phone: %s", async (mode) => {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const pending = Promise.withResolvers<void>();
  try {
    await page.clock.install();
    const requests: string[] = [];
    const rejected = mode === "expired" || mode === "closed";
    const open = page.getByRole("button", { name: "Open Portal" });
    await page.route("**/*", async (route) => {
      const request = route.request();
      const url = request.url();
      const launch = url === portalUrl;
      const embedded = request.frame() !== page.mainFrame();
      const destination = embedded ? "frame" : "document";
      requests.push(launch ? destination : `${request.method()} ${new URL(url).pathname}`);
      if (url === viewer) {
        return route.fulfill({
          contentType: "text/html",
          headers: { "Referrer-Policy": "no-referrer" },
          body: renderTelegramMiniAppPage({
            accountId: "ops",
            scriptNonce: "fixture",
            portal: true,
          }),
        });
      }
      if (url === "https://telegram.org/js/telegram-web-app.js") {
        return route.fulfill({
          contentType: "application/javascript",
          body: `window.Telegram = { WebApp: { initData: "signed", ready() {} } }`,
        });
      }
      if (url === "https://gateway.example/auth") {
        return rejected
          ? route.fulfill({ status: mode === "expired" ? 401 : 404 })
          : route.fulfill({ json: { portalUrl } });
      }
      if (url === "https://preview.example/" && request.method() === "HEAD") {
        if (mode === "pending HEAD") {
          await pending.promise;
        }
        return route.abort("connectionreset");
      }
      if (!launch) {
        return route.abort();
      }
      if (embedded && mode === "stalled") {
        await pending.promise;
      }
      if (embedded && mode === "aborted") {
        return route.abort();
      }
      return route.fulfill({
        contentType: "text/html",
        headers: mode === "denied" ? { "X-Frame-Options": "SAMEORIGIN" } : {},
        body: `<button onclick="this.textContent='Saved'">Save</button>`,
      });
    });
    const immediate = mode === "reset HEAD" || mode === "pending HEAD";
    const navigation = rejected ? undefined : page.waitForRequest(portalUrl);
    const failure =
      mode === "aborted" || mode === "denied"
        ? page.waitForEvent("requestfailed", (req) => req.url() === portalUrl)
        : undefined;
    await page.goto(`${viewer}#launchTicket=ticket`, { waitUntil: "domcontentloaded" });
    const help = page.locator("summary");
    const initial = ["GET /portal", "GET /js/telegram-web-app.js", "POST /auth"];
    if (rejected) {
      await page.getByText(/unavailable or the link expired/).waitFor();
      await help.tap();
      expect(await open.count()).toBe(0);
      expect(await page.locator("iframe").count()).toBe(0);
      expect(requests).toEqual(initial);
      return;
    }
    await navigation;
    await failure;
    const button = page.frameLocator("iframe").getByRole("button");
    expect((await help.boundingBox())?.height).toBe(44);
    if (!immediate) {
      await page.clock.fastForward(15_100);
      expect(await help.textContent()).toMatch(/If the Portal is blank/);
    }
    await help.tap();
    expect(await page.getByText(/\/controlui portal/).isVisible()).toBe(true);
    expect(await open.isVisible()).toBe(true);
    expect((await open.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    expect(await page.locator("details").textContent()).not.toContain("openclaw_portal");
    if (mode === "healthy" || immediate) {
      await button.tap();
      expect(await button.textContent()).toBe("Saved");
    }
    expect(requests).toEqual([...initial, "frame"]);
    const topLevel = page.waitForRequest(
      (req) => req.url() === portalUrl && req.frame() === page.mainFrame(),
    );
    await open.tap();
    expect((await topLevel).headers().referer).toBeUndefined();
    const save = page.getByRole("button", { name: "Save" });
    await save.tap();
    expect(await page.getByRole("button", { name: "Saved" }).isVisible()).toBe(true);
    expect(requests).toEqual([...initial, "frame", "document"]);
  } finally {
    pending.resolve();
    await page.close();
  }
});

async function serveHttps(handler: RequestListener) {
  const server = createServer({ key: PROXY_FIXTURE_KEY, cert: PROXY_FIXTURE_CERTIFICATE }, handler);
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected a loopback HTTPS port");
  }
  return `https://127.0.0.1:${address.port}`;
}

it("releases the stalled frame's HTTP cache entry before opening the same Portal", async () => {
  // Playwright routing disables the HTTP cache. Use two real, same-site HTTPS origins instead.
  const path = "/app?view=front&openclaw_portal=fixture";
  const requests: string[] = [];
  let cancelled = false;
  const app = await serveHttps((req, res) => {
    if (req.url === "/favicon.ico") {
      res.writeHead(204).end();
      return;
    }
    const destination = req.headers["sec-fetch-dest"];
    if (req.method !== "GET" || req.url !== path || req.headers.referer) {
      requests.push("unexpected");
      res.writeHead(400).end();
      return;
    }
    if (destination === "iframe") {
      requests.push("frame");
      res.once("close", () => {
        cancelled = true;
      });
      return; // Hold even the headers so Chromium keeps the cache entry busy.
    }
    requests.push(String(destination));
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<button onclick="this.textContent='Saved'">Save</button>`);
  });
  const gateway = await serveHttps((req, res) => {
    if (req.url === "/auth" && req.method === "POST") {
      req.resume();
      requests.push("auth");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ portalUrl: app + path }));
      return;
    }
    if (req.url !== "/portal") {
      res.writeHead(404).end();
      return;
    }
    const html = renderTelegramMiniAppPage({
      accountId: "ops",
      scriptNonce: "fixture",
      portal: true,
    });
    res.writeHead(200, { "Content-Type": "text/html", "Referrer-Policy": "no-referrer" });
    res.end(html.replace('src="https://telegram.org/js/telegram-web-app.js"', ""));
  });
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    ignoreHTTPSErrors: true,
  });
  try {
    await page.addInitScript(() => {
      Object.assign(window, { Telegram: { WebApp: { initData: "signed", ready() {} } } });
    });
    await page.goto(`${gateway}/portal#launchTicket=ticket`, { waitUntil: "domcontentloaded" });
    await expect.poll(() => requests).toEqual(["auth", "frame"]);
    await page.locator("summary").tap();
    expect(cancelled).toBe(false);
    await Promise.all([
      page.getByRole("button", { name: "Open Portal" }).tap(),
      expect
        .poll(() => ({ cancelled, requests }), { timeout: 3000 })
        .toEqual({
          cancelled: true,
          requests: ["auth", "frame", "document"],
        }),
    ]);
    await page.getByRole("button", { name: "Save" }).tap();
    expect(await page.getByRole("button", { name: "Saved" }).isVisible()).toBe(true);
  } finally {
    await page.close();
  }
});
