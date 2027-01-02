import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiBundledGatewayUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createImportedCustomThemeFixture } from "../test-helpers/custom-theme.ts";
import { resolveRenderedColors } from "../test-helpers/rendered-colors.ts";
import { twoFrames } from "./chat-presentation.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { installNativeEmbed } from "./native-nav.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI theme continuity during startup" });
const profileId = "theme-reader";
const browserOptions = { deviceScaleFactor: 2, locale: "en-US", serviceWorkers: "block" } as const;
const configResponse = (config: object, hash: string) => ({
  config,
  raw: JSON.stringify(config),
  hash,
});
const scenario = {
  presenceUsers: [{ id: profileId, name: "Theme Reader", self: true }],
  historyMessages: [{ role: "assistant", content: "Theme continuity is ready." }],
};
const ready = (page: Page) =>
  page.getByText("Theme continuity is ready.", { exact: true }).waitFor();
const appearance = (theme: string, mode: string) => ({
  theme: theme === "claw" ? mode : mode === "light" ? `${theme}-light` : theme,
  mode,
});
const variants = [
  { system: "light", mode: "dark", saved: true },
  { system: "dark", mode: "light", saved: true },
  { system: "light", mode: "system", saved: true },
  { system: "dark", mode: "system", saved: true },
  { system: "light", mode: "system", saved: false },
  { system: "dark", mode: "system", saved: false },
] as const;

type ThemeFrame = {
  theme: string | undefined;
  mode: string | undefined;
  html: string;
  body: string;
};

declare global {
  interface Window {
    themeBootFrames: ThemeFrame[];
    themeSiblingStorageObserved: boolean;
  }
}

const themeFrameObserver = `
window.themeBootFrames = [];
function sampleThemeFrame() {
  const root = document.documentElement;
  if (root && document.body) {
    const html = getComputedStyle(root);
    window.themeBootFrames.push({
      theme: root.dataset.theme,
      mode: root.dataset.themeMode, html: html.backgroundColor,
      body: getComputedStyle(document.body).backgroundColor
    });
  }
  requestAnimationFrame(sampleThemeFrame);
}
requestAnimationFrame(sampleThemeFrame);
`;

async function assertThemeFrames(
  page: Page,
  expected: { theme: string; mode: string },
): Promise<void> {
  await twoFrames(page);
  const { frames, stable, surfaces } = await page.evaluate(() => {
    const root = document.documentElement;
    const style = getComputedStyle(root);
    const sample = document.createElement("span");
    sample.style.display = "none";
    document.body.append(sample);
    const surfaceColors = ["--bg", "--bg-content"]
      .map((token) => style.getPropertyValue(token).trim())
      .filter(Boolean)
      .map((color) => {
        sample.style.backgroundColor = color;
        return getComputedStyle(sample).backgroundColor;
      });
    sample.remove();
    return {
      frames: window.themeBootFrames,
      stable: { theme: root.dataset.theme, mode: root.dataset.themeMode },
      surfaces: surfaceColors,
    };
  });
  expect(stable).toEqual(expected);
  expect(surfaces.length).toBeGreaterThan(0);
  expect(frames.length).toBeGreaterThan(0);
  const colors = await page.evaluate(
    resolveRenderedColors,
    Object.fromEntries([
      ...surfaces.map((color, index) => [`surface-${index}`, color]),
      ...frames.flatMap((frame, index) => [
        [`html-${index}`, frame.html],
        [`body-${index}`, frame.body],
      ]),
    ]),
  );
  const matchesSurface = (name: string) =>
    surfaces.some((_, index) => {
      const surface = colors[`surface-${index}`]!;
      const frame = colors[name]!;
      return (
        frame.red === surface.red &&
        frame.green === surface.green &&
        frame.blue === surface.blue &&
        frame.alpha === surface.alpha
      );
    });
  expect(
    frames.filter(
      (frame, index) =>
        frame.theme !== expected.theme ||
        frame.mode !== expected.mode ||
        !matchesSurface(`html-${index}`) ||
        !matchesSurface(`body-${index}`),
    ),
    `Every painted frame must use the resolved palette: ${JSON.stringify({ stable, surfaces })}`,
  ).toEqual([]);
}

async function checkStartup({
  system,
  mode,
  saved,
  width,
  custom = false,
  native = false,
}: {
  system: "light" | "dark";
  mode: "light" | "dark" | "system";
  saved: boolean;
  width: number;
  custom?: boolean;
  native?: boolean;
}) {
  let releaseAppScripts = () => {};
  await suite.withPage(
    {
      ...browserOptions,
      colorScheme: system,
      viewport: { width, height: 900 },
    },
    async ({ page }) => {
      if (native) {
        await installNativeEmbed(page, { platform: "ios", formFactor: "phone" });
      }
      const theme = saved ? "rose" : "claw";
      const resolvedMode = native || mode === "system" ? system : mode;
      const config = saved ? { ui: { prefs: { theme: "absolutely", themeMode: system } } } : {};
      const profileResponse = {
        status: "ok",
        entries: saved ? { "ui.theme": theme, "ui.themeMode": mode } : {},
      };
      const gateway = await installMockGateway(page, {
        ...scenario,
        awaitInitialRoster: false,
        presenceUsers: saved ? scenario.presenceUsers : [],
        deferredMethods: saved ? ["users.prefs.get"] : [],
        methodResponses: {
          "config.get": configResponse(config, "theme-boot"),
          "users.prefs.get": profileResponse,
        },
      });
      if (saved) {
        const gatewayUrl = controlUiBundledGatewayUrl(suite.server.baseUrl);
        const prefs = { theme, themeMode: mode };
        const local = custom
          ? { theme: "custom", customTheme: createImportedCustomThemeFixture() }
          : {};
        const scope = `${gatewayUrl}:profile:${profileId}`;
        const records: Array<[string, string]> = [
          [
            `openclaw.control.settings.v1:${gatewayUrl}`,
            JSON.stringify({ gatewayUrl, ...prefs, ...local }),
          ],
          [`openclaw.control.serverPrefs.v1:${scope}`, JSON.stringify(prefs)],
        ];
        if (custom) {
          records.push([
            `openclaw.control.serverPrefs.retained-local.v1:${scope}`,
            JSON.stringify({ theme: { state: "confirmed", value: "custom" } }),
          ]);
        }
        await page.addInitScript((entries) => {
          if (sessionStorage.getItem("theme-boot-seeded")) {
            return;
          }
          sessionStorage.setItem("theme-boot-seeded", "1");
          for (const [key, value] of entries) {
            localStorage.setItem(key, value);
          }
        }, records);
      }
      await page.addInitScript({ content: themeFrameObserver });
      const expectedAppearance = appearance(custom ? "custom" : theme, resolvedMode);
      let appScriptsReady = Promise.resolve();
      const appAssets = new URL("assets/", suite.server.baseUrl);
      await page.route(
        (url) =>
          url.origin === appAssets.origin &&
          url.pathname.startsWith(appAssets.pathname) &&
          !url.pathname.includes("/theme-boot-") &&
          url.pathname.endsWith(".js"),
        async (route) => {
          if (route.request().resourceType() === "script") {
            await appScriptsReady;
          }
          await route.fallback();
        },
      );
      for (const reload of [false, true]) {
        appScriptsReady = new Promise<void>((resolve) => {
          releaseAppScripts = resolve;
        });
        if (reload) {
          await page.reload({ waitUntil: "commit" });
        } else {
          await page.goto(`${suite.server.baseUrl}chat`, { waitUntil: "commit" });
        }
        await page.waitForFunction(() => window.themeBootFrames.length >= 2);
        releaseAppScripts();
        if (saved) {
          await gateway.waitForRequest("users.prefs.get");
          await page.locator(".agent-chat__composer-combobox textarea").waitFor();
          await twoFrames(page);
          if (reload) {
            await evaluateControlUiContext(page, (app) => {
              const records: Array<string | null> = [];
              const observer = new MutationObserver((entries) => {
                records.push(...entries.map((entry) => entry.attributeName));
              });
              observer.observe(document.documentElement, { attributes: true });
              const completed = new Promise<Array<string | null>>((resolve) => {
                const stop = app.theme.subscribe(() => {
                  stop();
                  queueMicrotask(() => {
                    records.push(...observer.takeRecords().map((record) => record.attributeName));
                    observer.disconnect();
                    resolve(records);
                  });
                });
              });
              Reflect.set(window, "themeReloadAppearanceWrites", completed);
            });
          }
          await gateway.resolveDeferred("users.prefs.get", profileResponse);
        }
        await ready(page);
        if (reload && saved) {
          expect(
            await page.evaluate(() => Reflect.get(window, "themeReloadAppearanceWrites")),
          ).toEqual([]);
        }
        await assertThemeFrames(page, expectedAppearance);
      }
    },
    async () => releaseAppScripts(),
  );
}

suite.define(() => {
  it.each([false, true])(
    "paints a saved import before the app loads and on reload (native: %s)",
    async (native) => {
      await checkStartup({
        system: "light",
        mode: native ? "dark" : "system",
        saved: true,
        width: native ? 390 : 1280,
        custom: true,
        native,
      });
    },
  );

  it("follows system appearance while a saved catalog theme is offline", async () => {
    await suite.withPage({ colorScheme: "dark" }, async ({ page }) => {
      const theme = "user/indigo";
      const gatewayUrl = controlUiBundledGatewayUrl(suite.server.baseUrl);
      const prefs = { theme, themeMode: "system" };
      const gateway = await installMockGateway(page, {
        awaitInitialRoster: false,
        deferredMethods: ["themes.list"],
        methodResponses: { "config.get": configResponse({ ui: { prefs } }, "indigo") },
      });
      await page.addInitScript(
        (settings) => {
          const key = `openclaw.control.settings.v1:${settings.gatewayUrl}`;
          localStorage.setItem(key, JSON.stringify(settings));
          localStorage.setItem(
            key + ":palette",
            JSON.stringify({
              theme: settings.theme,
              dark: { bg: "#261247", text: "white" },
              light: { bg: "#d3bef0", text: "black" },
            }),
          );
        },
        { gatewayUrl, ...prefs },
      );
      await page.goto(suite.server.baseUrl + "settings/appearance");
      await gateway.waitForRequest("themes.list");
      const claw = page.locator('button[data-theme-id="claw"]');
      expect(await claw.getAttribute("aria-pressed")).toBe("false");
      await gateway.setOnline(false);
      const background = () =>
        page.locator("html").evaluate((root) => getComputedStyle(root).backgroundColor);
      expect(await background()).toBe("rgb(38, 18, 71)");
      await page.emulateMedia({ colorScheme: "light" });
      await twoFrames(page);
      expect(await background()).toBe("rgb(211, 190, 240)");
    });
  });

  it("recovers the saved theme after an initial preference read failure without reconnecting", async () => {
    await suite.withPage(
      { colorScheme: "light", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const profileResponse = {
          status: "ok",
          entries: {
            "ui.theme": "knot",
            "ui.themeMode": "dark",
            "ui.fontUi": "jetbrains-mono",
            "ui.fontChat": "lora",
          },
        };
        const gateway = await installMockGateway(page, {
          ...scenario,
          awaitInitialRoster: false,
          heldMethods: ["users.prefs.get"],
          methodResponses: { "users.prefs.get": profileResponse },
        });
        await page.goto(`${suite.server.baseUrl}settings/appearance`);
        await gateway.waitForRequest("users.prefs.get");
        await gateway.rejectDeferred("users.prefs.get", {
          code: "UNAVAILABLE",
          message: "Synthetic temporary profile read failure",
        });
        const read = () =>
          page.evaluate(() => ({
            theme: document.documentElement.dataset.theme,
            mode: document.documentElement.dataset.themeMode,
          }));
        const capture = async (name: string) => {
          const frame = await takeControlUiScreenshotFrame(
            page,
            page.locator("openclaw-app"),
            [page.locator(".settings-theme-card--claw")],
            { animations: "disabled" },
          );
          await writeFile(path.join(suite.artifactDir, `${name}.png`), frame.png);
        };
        await expect.poll(read).toEqual({ theme: "light", mode: "light" });
        await capture("failed-read");
        await expect
          .poll(async () => (await gateway.getRequests("users.prefs.get")).length, {
            timeout: 5_000,
          })
          .toBe(2);
        await expect.poll(read).toEqual({ theme: "openknot", mode: "dark" });
        await expect
          .poll(() =>
            evaluateControlUiContext(page, (app) => ({
              fontUi: app.theme.settings.fontUi,
              fontChat: app.theme.settings.fontChat,
            })),
          )
          .toEqual({ fontUi: "jetbrains-mono", fontChat: "lora" });
        await expect
          .poll(() =>
            page.evaluate(() => ({
              ui: getComputedStyle(document.body).fontFamily,
              chat: getComputedStyle(document.querySelector(".settings-typography-preview__prose")!)
                .fontFamily,
            })),
          )
          .toMatchObject({
            ui: expect.stringContaining("JetBrains Mono"),
            chat: expect.stringContaining("Lora"),
          });
        await expect
          .poll(() => page.locator(".settings-theme-card--knot").getAttribute("class"))
          .toContain("settings-theme-card--active");
        expect(await gateway.getRequests("connect")).toHaveLength(1);
        await capture("recovered");
      },
    );
  });

  it("refreshes browser and status-bar colors on live theme, mode, accent, and breakpoint changes", async () => {
    await suite.withPage(
      { colorScheme: "dark", viewport: { width: 1440, height: 900 } },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          historyMessages: [{ role: "assistant", content: "Chrome colors are ready." }],
        });
        await page.addInitScript({ content: themeFrameObserver });
        await page.goto(`${suite.server.baseUrl}chat`);
        await page.getByText("Chrome colors are ready.", { exact: true }).waitFor();
        for (const prefs of [
          { theme: "claw", themeMode: "light", accent: "#123456" },
          { theme: "rose", themeMode: "light", accent: "#123456" },
          { theme: "rose", themeMode: "dark", accent: "#123456" },
          { theme: "rose", themeMode: "dark", accent: "#abcdef" },
        ]) {
          const config = { ui: { prefs } };
          await gateway.setMethodResponse(
            "config.get",
            configResponse(config, JSON.stringify(prefs)),
          );
          await gateway.emitGatewayEvent("config.changed", {});
          await expect
            .poll(() =>
              page.evaluate(() => ({
                theme: document.documentElement.dataset.theme,
                mode: document.documentElement.dataset.themeMode,
                accent: document.documentElement.style.getPropertyValue("--accent"),
              })),
            )
            .toEqual({ ...appearance(prefs.theme, prefs.themeMode), accent: prefs.accent });
          for (const viewport of [
            { width: 1440, height: 900 },
            { width: 390, height: 844 },
            { width: 900, height: 450 },
          ]) {
            await page.setViewportSize(viewport);
            await page.evaluate(() => {
              window.themeBootFrames = [];
            });
            await assertThemeFrames(page, appearance(prefs.theme, prefs.themeMode));
          }
        }
      },
    );
  });

  it.each(
    [1440, 390].flatMap((width) =>
      variants.map(({ system, mode, saved }) => ({ system, mode, saved, width })),
    ),
  )(
    "keeps every painted frame at $width px for system=$system mode=$mode saved=$saved",
    checkStartup,
  );

  it("keeps a ready tab's theme while another tab's profile is pending", async () => {
    await suite.withPage(
      {
        ...browserOptions,
        colorScheme: "light",
        viewport: { width: 1440, height: 900 },
      },
      async ({ context, page }) => {
        const profileResponse = {
          status: "ok",
          entries: { "ui.theme": "rose", "ui.themeMode": "dark" },
        };
        const config = {
          ui: { prefs: { theme: "claw", themeMode: "light", chatShowThinking: true } },
        };
        await installMockGateway(page, {
          ...scenario,
          methodResponses: {
            "config.get": configResponse(config, "ready-tab"),
            "users.prefs.get": profileResponse,
          },
        });
        await page.goto(`${suite.server.baseUrl}chat`);
        await ready(page);
        await page.waitForFunction(
          () =>
            document.documentElement.dataset.theme === "rose" &&
            document.documentElement.dataset.themeMode === "dark",
        );
        await page.evaluate(themeFrameObserver);
        await page.evaluate(
          (settingsKey) => {
            window.themeSiblingStorageObserved = false;
            window.addEventListener("storage", (event) => {
              if (event.key === settingsKey && event.newValue) {
                const settings = JSON.parse(event.newValue);
                if (settings.chatShowThinking === false) {
                  window.themeSiblingStorageObserved = true;
                }
              }
            });
          },
          `openclaw.control.settings.v1:${controlUiBundledGatewayUrl(suite.server.baseUrl)}`,
        );

        const pendingPage = await context.newPage();
        const nextConfig = {
          ui: { prefs: { ...config.ui.prefs, chatShowThinking: false } },
        };
        const pendingGateway = await installMockGateway(pendingPage, {
          ...scenario,
          awaitInitialRoster: false,
          heldMethods: ["users.prefs.get"],
          methodResponses: {
            "config.get": configResponse(nextConfig, "pending-tab"),
            "users.prefs.get": profileResponse,
          },
        });
        await page.bringToFront();
        await pendingPage.goto(`${suite.server.baseUrl}chat`, { waitUntil: "commit" });
        await pendingGateway.waitForRequest("users.prefs.get");
        await page.waitForFunction(() => window.themeSiblingStorageObserved, undefined, {
          polling: 25,
        });
        await assertThemeFrames(page, { theme: "rose", mode: "dark" });

        await pendingGateway.resolveDeferred("users.prefs.get", profileResponse);
        await pendingPage.bringToFront();
        await ready(pendingPage);
        await page.bringToFront();
        await assertThemeFrames(page, { theme: "rose", mode: "dark" });
      },
    );
  });
});
