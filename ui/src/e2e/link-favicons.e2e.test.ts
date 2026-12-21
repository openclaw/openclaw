import { expect, it } from "vitest";
import { createChatFlowE2eSuite, installMockGateway } from "./chat-flow.test-support.ts";

const suite = createChatFlowE2eSuite();
const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zb0YAAAAASUVORK5CYII=",
  "base64",
);

suite.define(() => {
  it("loads enabled favicons only through the authenticated same-origin route", async () => {
    const context = await suite.newBrowserContext({
      locale: "en-US",
      serviceWorkers: "block",
      viewport: { height: 600, width: 900 },
    });
    const page = await context.newPage();
    const destinationRequests: string[] = [];
    page.on("request", (request) => {
      if (request.url().startsWith("https://docs.example.com")) {
        destinationRequests.push(request.url());
      }
    });
    let faviconRequests = 0;
    await page.route("**/__openclaw__/link-favicon/docs.example.com", async (route) => {
      faviconRequests += 1;
      expect(route.request().headers()["authorization"]).toBe("Bearer e2e-device-token");
      await route.fulfill({ body: ONE_PIXEL_PNG, contentType: "image/png", status: 200 });
    });
    await installMockGateway(page, {
      automaticallyFetchFavicons: true,
      historyMessages: [
        {
          content: [{ type: "text", text: "Read [the docs](https://docs.example.com/guide)." }],
          role: "assistant",
          timestamp: Date.now(),
        },
      ],
    });

    try {
      await page.goto(`${suite.server.baseUrl}chat`);
      const icon = page.locator(
        'img.markdown-link-favicon[data-link-favicon-host="docs.example.com"]',
      );
      await expect.poll(() => icon.getAttribute("class")).toContain("is-loaded");
      expect(faviconRequests).toBe(1);
      expect(destinationRequests).toEqual([]);
    } finally {
      await suite.closeBrowserContext(context);
    }
  });

  it("makes zero favicon requests when the setting is explicitly off", async () => {
    const context = await suite.newBrowserContext({ serviceWorkers: "block" });
    const page = await context.newPage();
    let faviconRequests = 0;
    await page.route("**/__openclaw__/link-favicon/**", async (route) => {
      faviconRequests += 1;
      await route.abort();
    });
    await installMockGateway(page, {
      automaticallyFetchFavicons: false,
      historyMessages: [
        {
          content: [{ type: "text", text: "Read [the docs](https://docs.example.com/guide)." }],
          role: "assistant",
          timestamp: Date.now(),
        },
      ],
    });

    try {
      await page.goto(`${suite.server.baseUrl}chat`);
      await page.locator('a[href="https://docs.example.com/guide"]').waitFor();
      await page.waitForTimeout(100);
      expect(faviconRequests).toBe(0);
      expect(await page.locator("img.markdown-link-favicon").count()).toBe(0);
    } finally {
      await suite.closeBrowserContext(context);
    }
  });

  it("reserves link favicon slots from first paint with zero thread shift when bootstrap and favicons load asynchronously", async () => {
    const context = await suite.newBrowserContext({
      locale: "en-US",
      serviceWorkers: "block",
      viewport: { height: 600, width: 900 },
    });
    const page = await context.newPage();
    await page.addInitScript(() => {
      const win = window as Window & {
        faviconShiftEntries?: Array<{ value: number; inThread: boolean }>;
      };
      win.faviconShiftEntries = [];
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries() as Array<
          PerformanceEntry & {
            hadRecentInput?: boolean;
            value?: number;
            sources?: Array<{ node?: Element | null }>;
          }
        >) {
          if (!entry.hadRecentInput) {
            const inThread = (entry.sources ?? []).some((source) =>
              Boolean(source.node?.closest?.(".chat-thread")),
            );
            win.faviconShiftEntries?.push({ value: entry.value ?? 0, inThread });
          }
        }
      }).observe({ type: "layout-shift", buffered: true });
    });
    await installMockGateway(page, {
      automaticallyFetchFavicons: true,
      historyMessages: [
        {
          content: [
            {
              type: "text",
              text: "Check [Fast Documentation Guide](https://docs.example.com/guide) and [Missing Internal Portal](https://missing.example.com/app) in a paragraph long enough to wrap cleanly if favicon slots appear late on load.",
            },
          ],
          role: "assistant",
          timestamp: Date.now(),
        },
      ],
    });
    await page.route("**/control-ui-config.json*", async (route) => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 180);
      });
      await route.fallback();
    });
    await page.route("**/__openclaw__/link-favicon/**", async (route) => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 180);
      });
      if (route.request().url().includes("docs.example.com")) {
        await route.fulfill({ body: ONE_PIXEL_PNG, contentType: "image/png", status: 200 });
        return;
      }
      await route.fulfill({ body: "not found", contentType: "text/plain", status: 404 });
    });

    try {
      await page.goto(`${suite.server.baseUrl}chat`);
      const paragraph = page.locator(".chat-text p").first();
      await paragraph.waitFor();
      const snap = () =>
        paragraph.evaluate((el) => {
          const pRect = el.getBoundingClientRect();
          const links = Array.from(el.querySelectorAll("a"), (a) => {
            const r = a.getBoundingClientRect();
            const img = a.querySelector("img.markdown-link-favicon");
            const ir = img?.getBoundingClientRect();
            return {
              href: a.getAttribute("href"),
              x: Math.round(r.x),
              y: Math.round(r.y),
              w: Math.round(r.width),
              h: Math.round(r.height),
              hasIcon: Boolean(img),
              iconW: ir ? Math.round(ir.width) : 0,
              iconH: ir ? Math.round(ir.height) : 0,
            };
          });
          return { h: Math.round(pRect.height), links };
        });
      const before = await snap();
      expect(before.links).toHaveLength(2);
      expect(before.links.every((link) => link.hasIcon && link.iconW > 0 && link.iconH > 0)).toBe(
        true,
      );

      const loadedIcon = page.locator(
        'img.markdown-link-favicon[data-link-favicon-host="docs.example.com"]',
      );
      const failedIcon = page.locator(
        'img.markdown-link-favicon[data-link-favicon-host="missing.example.com"]',
      );
      await expect.poll(() => loadedIcon.getAttribute("class")).toContain("is-loaded");
      await expect.poll(() => failedIcon.getAttribute("data-link-favicon-state")).toBe("failed");

      expect(await snap()).toEqual(before);
      const shiftEntries = await page.evaluate(
        () =>
          (window as Window & { faviconShiftEntries?: Array<{ value: number; inThread: boolean }> })
            .faviconShiftEntries ?? [],
      );
      expect(shiftEntries.filter((entry) => entry.inThread)).toEqual([]);
    } finally {
      await suite.closeBrowserContext(context);
    }
  });
});
