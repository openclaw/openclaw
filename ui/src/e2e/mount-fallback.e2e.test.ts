import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { serveControlUiStartupRequest } from "../../../src/gateway/control-ui-availability.js";
import { inlineControlUiStatusSidebar } from "../../config/control-ui-status-sidebar.ts";
import { pauseVirtualClock, type ControlUiE2eServer } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const indexHtmlPath = path.resolve(
  process.cwd(),
  path.basename(process.cwd()) === "ui" ? "index.html" : "ui/index.html",
);
const renderEvent = "openclaw-control-ui-rendered";
const loadCountKey = "openclaw.control-ui-e2e.mount-fallback-loads";
const renderCountKey = "openclaw.control-ui-e2e.mount-fallback-renders";
const pageOptions = { serviceWorkers: "block", viewport: { height: 900, width: 1280 } } as const;
const counter = (page: Page, key: string) =>
  page.evaluate((storageKey) => sessionStorage.getItem(storageKey), key);
let syntheticModuleRenders = false;

async function startRegisteredElementFixture(): Promise<ControlUiE2eServer> {
  const indexHtml = inlineControlUiStatusSidebar(await readFile(indexHtmlPath, "utf8"));
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.searchParams.has("starting")) {
      void serveControlUiStartupRequest(
        request,
        response,
        { ok: false, status: "starting", uptimeMs: 0, pendingReason: "fixture startup" },
        url,
        { controlUiEnabled: true, controlUiBasePath: "" },
      )
        .then((served) => {
          if (!served) {
            response.writeHead(404).end();
          }
        })
        .catch((error: unknown) => {
          response.destroy(error instanceof Error ? error : new Error(String(error)));
        });
      return;
    }
    const { pathname } = url;
    const module = pathname === "/src/main.ts";
    const body =
      pathname === "/src/main.ts"
        ? syntheticModuleRenders
          ? `customElements.define("openclaw-app", class extends HTMLElement {
              connectedCallback() {
                this.textContent = "Application rendered";
                window.dispatchEvent(new Event(${JSON.stringify(renderEvent)}));
              }
            });`
          : 'customElements.define("openclaw-app", class extends HTMLElement {});'
        : pathname === "/"
          ? indexHtml
          : undefined;
    response.statusCode = body === undefined ? 404 : 200;
    if (body !== undefined) {
      response.setHeader(
        "content-type",
        `${module ? "text/javascript" : "text/html"}; charset=utf-8`,
      );
    }
    response.end(body);
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Registered-element fixture did not acquire a loopback port");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}/`,
    close: promisify(server.close.bind(server)),
  };
}

async function preparePage(page: Page): Promise<void> {
  await page.addInitScript(
    ({ loadKey, renderedEvent, renderKey }) => {
      const increment = (key: string) =>
        sessionStorage.setItem(
          key,
          String(Number.parseInt(sessionStorage.getItem(key) ?? "0", 10) + 1),
        );
      increment(loadKey);
      window.addEventListener(renderedEvent, () => increment(renderKey));
    },
    { loadKey: loadCountKey, renderedEvent: renderEvent, renderKey: renderCountKey },
  );
  await page.clock.install();
  await pauseVirtualClock(page);
}

async function exhaustMountRecovery(page: Page): Promise<void> {
  // Every document gets a fresh grace period; only three recovery navigations
  // are allowed before a broken bundle must leave the terminal fallback visible.
  for (let recovery = 1; recovery <= 3; recovery += 1) {
    const navigation = page.waitForNavigation({ waitUntil: "domcontentloaded" });
    await page.clock.runFor(12_001);
    const response = await navigation;
    expect(new URL(response!.url()).searchParams.get("openclaw_mount_recovery")).toBe(
      String(recovery),
    );
    expect(await counter(page, loadCountKey)).toBe(String(recovery + 1));
  }
  await page.clock.runFor(12_001);
  await page.getByRole("heading", { name: "OpenClaw didn’t start" }).waitFor();
  expect(await page.locator("#openclaw-mount-fallback-summary").textContent()).toContain(
    "The app didn’t load in this tab",
  );
  await page.clock.runFor(60_000);
  expect(await counter(page, loadCountKey)).toBe("4");
}

const registeredElementSuite = createControlUiE2eSuite({
  name: "Control UI static mount fallback E2E",
  startServer: startRegisteredElementFixture,
  startServerBeforeBrowser: true,
});

registeredElementSuite.define(() => {
  it("keeps compact startup and stalled-mount headings on the same line", async () => {
    await registeredElementSuite.withPage({ ...pageOptions, hasTouch: true }, async ({ page }) => {
      await preparePage(page);
      await page.route("**/src/main.ts", () => {});
      const url = registeredElementSuite.server.baseUrl;
      for (const viewport of [
        { width: 390, height: 844 },
        { width: 820, height: 1180 },
      ]) {
        await page.setViewportSize(viewport);
        expect((await page.goto(url + "?starting"))?.status()).toBe(503);
        const starting = page.getByRole("heading", { name: "OpenClaw is starting", exact: true });
        await starting.waitFor();
        const startupBox = (await starting.boundingBox())!;

        await page.goto(url, { waitUntil: "commit" });
        await page.locator("#openclaw-boot-shell").waitFor();
        await page.clock.runFor(12_001);
        const stalled = page.getByRole("heading", {
          name: "OpenClaw is still loading",
          exact: true,
        });
        await stalled.waitFor();
        const stalledBox = (await stalled.boundingBox())!;
        expect(Math.abs(startupBox.y - stalledBox.y)).toBeLessThanOrEqual(1);
        expect(
          Math.abs(startupBox.x + startupBox.width / 2 - stalledBox.x - stalledBox.width / 2),
        ).toBeLessThanOrEqual(1);
      }
    });
  });

  it.each(["dark", "light"] as const)(
    "uses the saved %s palette for both sidebar surfaces before the app loads",
    async (themeMode) => {
      const palette = await readFile(
        path.join(path.dirname(indexHtmlPath), "public/themes/absolutely.css"),
      );
      await registeredElementSuite.withPage(pageOptions, async ({ page }) => {
        await page.addInitScript((mode) => {
          localStorage.setItem(
            "openclaw.control.settings.v1",
            JSON.stringify({ theme: "absolutely", themeMode: mode }),
          );
        }, themeMode);
        await page.route("**/themes/absolutely.css", (route) =>
          route.fulfill({ contentType: "text/css", body: palette }),
        );
        await page.route("**/src/main.ts", (route) => route.abort());
        await page.goto(registeredElementSuite.server.baseUrl);
        const sidebar = page.locator("#openclaw-boot-shell .status-sidebar");
        const { rail, panel, themeRail, themePanel } = await sidebar.evaluate((element) => {
          const probe = document.createElement("span");
          element.append(probe);
          probe.style.color = "var(--sidebar-rail-surface)";
          const expectedRail = getComputedStyle(probe).color;
          probe.style.color = "var(--bg)";
          const expectedPanel = getComputedStyle(probe).color;
          probe.remove();
          return {
            rail: getComputedStyle(element).backgroundColor,
            panel: getComputedStyle(element.querySelector(".status-sidebar__panel")!)
              .backgroundColor,
            themeRail: expectedRail,
            themePanel: expectedPanel,
          };
        });
        expect(rail).toBe(themeRail);
        expect(panel).toBe(themePanel);
      });
    },
  );

  it("keeps the desktop rail in place when the download stalls", async () => {
    await registeredElementSuite.withPage(pageOptions, async ({ page }) => {
      await preparePage(page);
      await page.addInitScript(() => {
        localStorage.setItem(
          "openclaw.control.settings.v1",
          JSON.stringify({ theme: "absolutely", themeMode: "dark" }),
        );
      });
      await page.route("**/themes/absolutely.css*", (route) =>
        route.fulfill({
          contentType: "text/css",
          body: ':root[data-theme="absolutely"] { --bg-content: #1b1b1a; --text-strong: #e8e8e2; }',
        }),
      );
      await page.route("**/src/main.ts", () => {
        // The entry request stays pending until the browser closes the page.
      });
      await page.goto(registeredElementSuite.server.baseUrl, { waitUntil: "commit" });
      const bootSidebar = page.locator("#openclaw-boot-shell .status-sidebar");
      const fallbackSidebar = page.locator("#openclaw-mount-fallback .status-sidebar");
      await bootSidebar.waitFor();
      await expect
        .poll(() =>
          page
            .locator("#openclaw-boot-shell .connect-splash__main")
            .evaluate((canvas) => getComputedStyle(canvas).backgroundColor),
        )
        .toBe("rgb(27, 27, 26)");
      const before = await bootSidebar.boundingBox();
      await page.clock.runFor(12_001);
      await page.getByRole("heading", { name: "OpenClaw is still loading", exact: true }).waitFor();
      expect(await fallbackSidebar.boundingBox()).toEqual(before);
      expect(
        await page
          .locator("#openclaw-mount-fallback")
          .evaluate((fallback) => getComputedStyle(fallback).backgroundColor),
      ).toBe("rgb(14, 16, 21)");
      expect(
        await fallbackSidebar
          .locator("[data-status-rail-item]")
          .evaluateAll((slots) => slots.map((slot) => slot.getAttribute("data-status-rail-item"))),
      ).toEqual(["agent", "sessions", "people", "pages", "search", "home", "inbox", "profile"]);
      expect(await fallbackSidebar.locator("a, button, [tabindex]").count()).toBe(0);

      await page.setViewportSize({ width: 820, height: 900 });
      expect(await fallbackSidebar.isHidden()).toBe(true);
      expect(await page.getByRole("img", { name: "OpenClaw", exact: true }).isVisible()).toBe(true);
    });
  });

  it("shows the fallback when registration never produces an application render", async () => {
    syntheticModuleRenders = false;
    await registeredElementSuite.withPage(pageOptions, async ({ page }) => {
      await preparePage(page);
      await page.goto(registeredElementSuite.server.baseUrl, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => customElements.get("openclaw-app") !== undefined);

      expect(await page.locator("#openclaw-boot-shell").isVisible()).toBe(true);
      expect(
        await page.locator("#openclaw-boot-shell .loading-skeleton__composer").isVisible(),
      ).toBe(true);
      expect(await counter(page, renderCountKey)).toBeNull();

      await exhaustMountRecovery(page);

      expect(await page.getByRole("button", { name: "Reload" }).isVisible()).toBe(true);
      if (process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR) {
        await page.screenshot({
          path: registeredElementSuite.artifactDir + "/bootstrap-manual-reload-desktop.png",
          animations: "disabled",
        });
      }
      expect(await counter(page, renderCountKey)).toBeNull();

      const drag = await page.evaluate(() => {
        const fallback = document.getElementById("openclaw-mount-fallback")!;
        const press = (target: Element, button = 0, handled = false) => {
          const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button });
          if (handled) {
            event.preventDefault();
          }
          target.dispatchEvent(event);
          return event.defaultPrevented;
        };
        const withoutBridge = press(fallback);
        const messages: unknown[] = [];
        Object.defineProperty(window, "webkit", {
          configurable: true,
          value: {
            messageHandlers: {
              openclawWindowDrag: { postMessage: (message: unknown) => messages.push(message) },
            },
          },
        });
        try {
          const background = press(fallback);
          const panel = [
            ".mount-fallback__panel",
            ".mount-fallback__panel h1",
            "#openclaw-mount-retry",
          ].map((selector) => press(fallback.querySelector(selector)!));
          const secondary = press(fallback, 2);
          press(fallback, 0, true);
          return { withoutBridge, background, panel, secondary, messages };
        } finally {
          Reflect.deleteProperty(window, "webkit");
        }
      });
      expect(drag).toEqual({
        withoutBridge: false,
        background: true,
        panel: [false, false, false],
        secondary: false,
        messages: [{ type: "window-drag" }],
      });

      syntheticModuleRenders = true;
      await Promise.all([
        page.waitForNavigation({ waitUntil: "domcontentloaded" }),
        page.getByRole("button", { name: "Reload" }).click(),
      ]);
      await page.getByText("Application rendered", { exact: true }).waitFor();
      await page.clock.runFor(12_001);

      expect(await page.locator("#openclaw-mount-fallback").isHidden()).toBe(true);
      expect(await counter(page, renderCountKey)).toBe("1");
    });
  });
});

const runtimeFailureSuite = createControlUiE2eSuite({
  name: "Control UI failed runtime mount E2E",
  startServerBeforeBrowser: true,
});

runtimeFailureSuite.define(() => {
  it("does not complete startup when application runtime creation throws", async () => {
    await runtimeFailureSuite.withPage(pageOptions, async ({ page }) => {
      await preparePage(page);
      await page.addInitScript(() => {
        const browserGetComputedStyle = globalThis.getComputedStyle.bind(globalThis);
        Object.defineProperty(globalThis, "getComputedStyle", {
          configurable: true,
          value: (element: Element, pseudoElement?: string | null) => {
            if (element === document.documentElement) {
              throw new Error("forced application runtime creation failure");
            }
            return browserGetComputedStyle(element, pseudoElement);
          },
        });
      });
      const failed = page.waitForEvent("pageerror", {
        predicate: (error) => error.message === "forced application runtime creation failure",
      });
      await page.goto(runtimeFailureSuite.server.baseUrl, { waitUntil: "domcontentloaded" });
      await failed;

      await exhaustMountRecovery(page);

      expect(await counter(page, renderCountKey)).toBeNull();
    });
  });
});
