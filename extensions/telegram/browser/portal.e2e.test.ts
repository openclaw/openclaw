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

it.each(["stalled", "aborted", "denied", "healthy"])(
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
      await page.route("**/*", async (route) => {
        const request = route.request();
        const url = request.url();
        requests.push(`${request.method()} ${url}`);
        if (url === viewer) {
          return route.fulfill({
            contentType: "text/html",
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
          return route.fulfill({ json: { portalUrl } });
        }
        if (url === "https://preview.example/") {
          return route.fulfill({ status: 401 });
        }
        if (url !== portalUrl) {
          return route.abort();
        }
        if (mode === "stalled") {
          await pending.promise;
        }
        if (mode === "aborted") {
          return route.abort();
        }
        return route.fulfill({
          contentType: "text/html",
          headers: mode === "denied" ? { "X-Frame-Options": "DENY" } : {},
          body: `<button onclick="this.textContent='Saved'">Save</button>`,
        });
      });
      const navigation = page.waitForRequest(portalUrl);
      const failure =
        mode === "aborted" || mode === "denied"
          ? page.waitForEvent("requestfailed", (req) => req.url() === portalUrl)
          : undefined;
      await page.goto(`${viewer}#launchTicket=ticket`, { waitUntil: "domcontentloaded" });
      await navigation;
      await failure;
      const button = page.frameLocator("iframe").getByRole("button");
      if (mode === "healthy") {
        await button.waitFor();
      }
      const help = page.locator("summary");
      expect(await help.isVisible()).toBe(true);
      await page.clock.fastForward(15_100);
      expect(await help.textContent()).toMatch(/If the Portal is blank/);
      await help.tap();
      expect(await page.getByText(/\/controlui portal/).isVisible()).toBe(true);
      await help.tap();
      pending.resolve();
      if (mode === "healthy" || mode === "stalled") {
        await button.tap();
        expect(await button.textContent()).toBe("Saved");
      }
      expect(requests).toEqual([
        `GET ${viewer}`,
        "GET https://telegram.org/js/telegram-web-app.js",
        "POST https://gateway.example/auth",
        "HEAD https://preview.example/",
        `GET ${portalUrl}`,
      ]);
    } finally {
      pending.resolve();
      await page.close();
    }
  },
);
