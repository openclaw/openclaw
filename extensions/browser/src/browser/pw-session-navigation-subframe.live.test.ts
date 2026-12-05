import { once } from "node:events";
import { createServer } from "node:http";
import { acquireTestPortBlock } from "openclaw/plugin-sdk/test-env";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isLiveTestEnabled } from "../../test-support.js";
import { withPageNavigationRequestGuard } from "./pw-session-navigation.js";

// Subframe interception is decided per CDP Fetch.requestPaused event, so this
// contract needs a real Chromium and a real iframe navigation.
describe.skipIf(!isLiveTestEnabled())("denied subframe documents (real Chromium)", () => {
  let browser: Browser;
  let ports: Awaited<ReturnType<typeof acquireTestPortBlock>> | undefined;
  let pageUrl: string;
  let subframeUrl: string;
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" }).end("<title>fixture</title><body></body>");
  });

  beforeAll(async () => {
    ports = await acquireTestPortBlock({ offsets: [0] });
    server.listen(ports.port, "127.0.0.1");
    await once(server, "listening");
    pageUrl = `http://127.0.0.1:${ports.port}/`;
    subframeUrl = `http://localhost:${ports.port}/frame`;
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      args: ["--no-proxy-server", "--site-per-process"],
    });
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await ports?.release();
  });

  const policy = () => ({ ssrfPolicy: { allowedHostnames: ["127.0.0.1"] } });

  it("keeps the interaction alive when a page embeds a denied iframe", async () => {
    const page = await browser.newPage();
    try {
      await page.goto(pageUrl);
      const result = await withPageNavigationRequestGuard({
        page,
        ...policy(),
        tolerateSubframeDenial: true,
        action: async () => {
          await page.evaluate((url) => {
            const frame = document.createElement("iframe");
            frame.src = url;
            document.body.append(frame);
          }, subframeUrl);
          await page.waitForTimeout(500);
          return await page.evaluate(() => document.title);
        },
      });
      expect(result).toBe("fixture");
    } finally {
      await page.close();
    }
  });

  it("fails the interaction on a denied iframe when the caller does not tolerate it", async () => {
    const page = await browser.newPage();
    try {
      await page.goto(pageUrl);
      await expect(
        withPageNavigationRequestGuard({
          page,
          ...policy(),
          action: async () => {
            await page.evaluate((url) => {
              const frame = document.createElement("iframe");
              frame.src = url;
              document.body.append(frame);
            }, subframeUrl);
            await page.waitForTimeout(500);
          },
        }),
      ).rejects.toThrow(/blocked|private/i);
    } finally {
      await page.close();
    }
  });

  it("still blocks a top-level navigation to the denied host", async () => {
    const page = await browser.newPage();
    try {
      await page.goto(pageUrl);
      await expect(
        withPageNavigationRequestGuard({
          page,
          ...policy(),
          tolerateSubframeDenial: true,
          action: async () => {
            await page.evaluate((url) => {
              location.href = url;
            }, subframeUrl);
            await page.waitForTimeout(500);
          },
        }),
      ).rejects.toThrow(/blocked|private/i);
    } finally {
      await page.close();
    }
  });
});
