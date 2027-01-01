import { expectDefined } from "@openclaw/normalization-core";
import { getImageMetadata } from "openclaw/plugin-sdk/media-runtime";
import type { WebSocket } from "openclaw/plugin-sdk/websocket-runtime";
import type { Browser, Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getPlaywrightCore } from "../playwright-core.runtime.js";
import { dismissPanelPasskey, watchPanelPasskeys } from "../pw-panel-passkeys.js";
import { ensurePageState } from "../pw-session.js";
import { runPageEmulationTransition } from "../pw-tools-core.state.js";
import { attachBrowserScreencastViewer, stopBrowserScreencasts } from "./session.js";
import { parseScreencastFrame, screencastParams, ScreencastViewer } from "./test-support.js";

const state = vi.hoisted(() => ({ page: undefined as Page | undefined }));
vi.mock("../pw-ai-module.js", () => ({
  getPwAiModule: async () => ({
    getPageForTargetId: async () => {
      if (!state.page) {
        throw new Error("Chromium page is not initialized");
      }
      return state.page;
    },
    runPageEmulationTransitionForPage: <T>(
      targetPage: Page,
      signal: AbortSignal | undefined,
      run: () => Promise<T>,
    ) => runPageEmulationTransition({ state: ensurePageState(targetPage), signal, run }),
  }),
}));

describe.runIf(process.env.OPENCLAW_BROWSER_SCREENCAST_E2E === "1")(
  "browser screencast in Chromium",
  () => {
    let browser: Browser;
    let page: Page;

    beforeAll(async () => {
      browser = await getPlaywrightCore().chromium.launch({
        headless: true,
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      });
      page = await browser.newPage({ viewport: { width: 800, height: 600 } });
      await page.setContent(
        "<title>Screencast proof</title><style>body{height:2000px;background:#ffc}</style><h1>Live browser</h1>",
      );
      state.page = page;
    });

    afterAll(async () => {
      await stopBrowserScreencasts();
      state.page = undefined;
      await browser?.close();
    });

    it("keeps a pending passkey on a history update but not in a replacement document", async () => {
      const login = await browser.newPage();
      try {
        const url = "http://localhost/login";
        await login.route("http://localhost/**", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: `<input aria-label="Email"><button>Sign in</button><output></output>
              <script>
                document.querySelector("button").onclick = async () => {
                  try {
                    await navigator.credentials.get({publicKey: {challenge: new Uint8Array(32), timeout: 60000}});
                  } catch (error) {
                    document.querySelector("output").textContent = error.toString();
                  }
                };
              </script>`,
          }),
        );
        await login.goto(url);
        const cdp = await login.context().newCDPSession(login);
        await cdp.send("WebAuthn.enable");
        await cdp.send("WebAuthn.addVirtualAuthenticator", {
          options: { protocol: "ctap2", transport: "usb", automaticPresenceSimulation: false },
        });
        let pending = false;
        const stopWatching = await watchPanelPasskeys(login, (value) => {
          pending = value;
        });
        const email = login.getByRole("textbox", { name: "Email" });
        await email.fill("retained@example.test");
        await login.getByRole("button").click();
        await expect.poll(() => pending).toBe(true);
        await Promise.all([
          login.waitForURL(url + "#challenge"),
          login.evaluate(() => history.replaceState(null, "", "#challenge")),
        ]);
        expect(await dismissPanelPasskey(login)).toBe(true);
        await expect
          .poll(() => login.locator("output").textContent())
          .toBe("NotAllowedError: The operation either timed out or was not allowed.");
        expect(await email.inputValue()).toBe("retained@example.test");
        await expect.poll(() => pending).toBe(false);
        await login.getByRole("button").click();
        await expect.poll(() => pending).toBe(true);
        await login.reload();
        await expect.poll(() => pending).toBe(false);
        expect(await dismissPanelPasskey(login)).toBe(false);
        stopWatching();
      } finally {
        await login.close();
      }
    });

    it("streams JPEG with CSS viewport dimensions and closes when the page closes", async () => {
      const viewer = new ScreencastViewer();
      attachBrowserScreencastViewer(screencastParams(), viewer as unknown as WebSocket);
      await expect.poll(() => viewer.frames().length, { timeout: 5_000 }).toBeGreaterThan(0);
      const frame = parseScreencastFrame(
        expectDefined(viewer.frames()[0], "Chromium screencast frame"),
      );
      const viewport = await page.evaluate(() => ({
        width: window.innerWidth,
        height: window.innerHeight,
        scrollbarWidth: window.innerWidth - document.documentElement.clientWidth,
        scrollbarHeight: window.innerHeight - document.documentElement.clientHeight,
      }));
      expect(frame.jpeg.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
      expect(frame.header.cssWidth).toBe(viewport.width);
      expect(frame.header.cssHeight).toBe(viewport.height);
      console.log(
        `Chromium screencast: JPEG FF D8; CSS ${frame.header.cssWidth}x${frame.header.cssHeight}; inner ${viewport.width}x${viewport.height}; scrollbar delta ${viewport.scrollbarWidth}x${viewport.scrollbarHeight}`,
      );
      await page.close();
      await expect.poll(() => viewer.close.mock.calls).toContainEqual([4004, "target_closed"]);
      console.log("Chromium screencast: page close -> 4004 target_closed");
    });

    it("sends a 2x settled JPEG only within each viewer's bounds and delivers same-viewport repaints to both", async () => {
      const hidpiPage = await browser.newPage({ viewport: { width: 629, height: 971 } });
      const previousPage = state.page;
      state.page = hidpiPage;
      try {
        await hidpiPage.setContent(
          "<style>body{margin:0;height:3000px;font:14px sans-serif}#b{position:fixed;top:8px;left:8px}</style><button id='b'>Before</button>",
        );
        const hidpi = new ScreencastViewer();
        const lowdpi = new ScreencastViewer();
        attachBrowserScreencastViewer(
          screencastParams({ targetId: "hidpi-target", maxWidth: 1258, maxHeight: 1942 }),
          hidpi as unknown as WebSocket,
        );
        attachBrowserScreencastViewer(
          screencastParams({ targetId: "hidpi-target", maxWidth: 629, maxHeight: 971 }),
          lowdpi as unknown as WebSocket,
        );
        const expectLowdpiWithinBounds = async () => {
          for (const wire of lowdpi.frames()) {
            const dims = await getImageMetadata(parseScreencastFrame(wire).jpeg);
            expect(dims?.width).toBeLessThanOrEqual(629);
            expect(dims?.height).toBeLessThanOrEqual(971);
          }
        };
        await expect
          .poll(
            async () => {
              const latest = hidpi.frames().at(-1);
              return latest ? await getImageMetadata(parseScreencastFrame(latest).jpeg) : null;
            },
            { timeout: 5_000 },
          )
          .toEqual({ width: 1258, height: 1942 });
        const waitForTransientFrames = () =>
          new Promise<void>((resolve) => {
            setTimeout(resolve, 250);
          });
        await waitForTransientFrames();
        await expectLowdpiWithinBounds();
        await hidpiPage.evaluate(() => window.scrollTo(0, 1200));
        await expect
          .poll(
            async () => {
              const latest = hidpi.frames().at(-1);
              if (!latest) {
                return null;
              }
              const parsed = parseScreencastFrame(latest);
              const dims = await getImageMetadata(parsed.jpeg);
              return { scrollY: parsed.header.scrollY, dims };
            },
            { timeout: 5_000 },
          )
          .toEqual({ scrollY: 1200, dims: { width: 1258, height: 1942 } });
        await waitForTransientFrames();
        await expectLowdpiWithinBounds();
        const beforeCountHi = hidpi.frames().length;
        const beforeCountLow = lowdpi.frames().length;
        await hidpiPage.evaluate(() => {
          const btn = document.getElementById("b");
          if (btn) {
            btn.textContent = "After click";
          }
        });
        await expect
          .poll(() => hidpi.frames().length, { timeout: 5_000 })
          .toBeGreaterThan(beforeCountHi);
        await expect
          .poll(() => lowdpi.frames().length, { timeout: 5_000 })
          .toBeGreaterThan(beforeCountLow);
        await expect
          .poll(
            async () => {
              const latest = hidpi.frames().at(-1);
              return latest ? await getImageMetadata(parseScreencastFrame(latest).jpeg) : null;
            },
            { timeout: 5_000 },
          )
          .toEqual({ width: 1258, height: 1942 });
        await waitForTransientFrames();
        await expectLowdpiWithinBounds();
        const metrics = await hidpiPage.evaluate(() => [
          window.innerWidth,
          window.innerHeight,
          window.devicePixelRatio,
        ]);
        expect(metrics).toEqual([629, 971, 1]);
      } finally {
        await stopBrowserScreencasts();
        state.page = previousPage;
        await hidpiPage.close();
      }
    });
  },
);
