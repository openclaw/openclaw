import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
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

it.each(["stalled", "aborted", "denied", "healthy", "expired", "closed"])(
  "keeps Portal recovery usable on a phone: %s frame",
  async (mode) => {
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
        if (url === "https://preview.example/") {
          return route.fulfill({ status: 401 });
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
      if (mode === "healthy") {
        await button.waitFor();
      }
      expect((await help.boundingBox())?.height).toBe(44);
      await page.clock.fastForward(15_100);
      expect(await help.textContent()).toMatch(/If the Portal is blank/);
      await help.tap();
      expect(await page.getByText(/\/controlui portal/).isVisible()).toBe(true);
      expect(await open.isVisible()).toBe(true);
      expect((await open.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      expect(await page.locator("details").textContent()).not.toContain("openclaw_portal");
      if (mode === "healthy") {
        await button.tap();
        expect(await button.textContent()).toBe("Saved");
      }
      expect(requests).toEqual([...initial, "HEAD /", "frame"]);
      const topLevel = page.waitForRequest(
        (req) => req.url() === portalUrl && req.frame() === page.mainFrame(),
      );
      await open.tap();
      expect((await topLevel).headers().referer).toBeUndefined();
      const save = page.getByRole("button", { name: "Save" });
      await save.tap();
      expect(await page.getByRole("button", { name: "Saved" }).isVisible()).toBe(true);
      expect(requests).toEqual([...initial, "HEAD /", "frame", "document"]);
    } finally {
      pending.resolve();
      await page.close();
    }
  },
);
