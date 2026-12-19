import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import {
  BUILTIN_THEMES,
  type ThemeDescriptor,
} from "../../../packages/gateway-protocol/src/theme.ts";
import {
  buildPublicSessionContentSecurityPolicy,
  renderPublicSessionDocument,
} from "../../../src/gateway/control-ui-public-session-render.js";
import { buildControlUiSessionEntryUrl } from "../../../src/gateway/control-ui-session-entry-path.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  createThemeDefinitionFixture,
  createThemePaletteFixture,
} from "../../../test/helpers/theme-fixture.js";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiBundledGatewayUrl,
  controlUiBundledSettingsStorageKey,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { resolveRenderedColors } from "../test-helpers/rendered-colors.ts";
import { twoFrames } from "./chat-presentation.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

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
}: {
  system: "light" | "dark";
  mode: "light" | "dark" | "system";
  saved: boolean;
  width: number;
}) {
  let releaseAppScripts = () => {};
  await suite.withPage(
    {
      ...browserOptions,
      colorScheme: system,
      viewport: { width, height: 900 },
    },
    async ({ page }) => {
      const theme = saved ? "rose" : "claw";
      const resolvedMode = mode === "system" ? system : mode;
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
        await page.addInitScript(
          (entries) => {
            if (sessionStorage.getItem("theme-boot-seeded")) {
              return;
            }
            sessionStorage.setItem("theme-boot-seeded", "1");
            for (const [key, value] of entries) {
              localStorage.setItem(key, value);
            }
          },
          [
            [
              `openclaw.control.settings.v1:${gatewayUrl}`,
              JSON.stringify({ gatewayUrl, ...prefs }),
            ],
            [
              `openclaw.control.serverPrefs.v1:${gatewayUrl}:profile:${profileId}`,
              JSON.stringify(prefs),
            ],
          ] satisfies Array<[string, string]>,
        );
      }
      await page.addInitScript({ content: themeFrameObserver });
      const expectedAppearance = appearance(theme, resolvedMode);
      let appScriptsReady = Promise.resolve();
      const appAssets = new URL("assets/", suite.server.baseUrl);
      await page.route(
        (url) =>
          url.origin === appAssets.origin &&
          url.pathname.startsWith(appAssets.pathname) &&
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
  it("preserves reader defaults across system modes and readable themed text buttons", async () => {
    const index = await fetch(suite.server.baseUrl).then((response) => response.text());
    const themeScript = index.match(
      /<script\b[^>]*\bid="openclaw-boot"[^>]*>([\s\S]*?)<\/script>/u,
    )?.[1];
    expect(themeScript).toBeDefined();
    await suite.withPage({ ...browserOptions, colorScheme: "light" }, async ({ page }) => {
      await page.route("**/anonymous-theme-reader*", (route) => {
        const script = new URL(route.request().url()).searchParams.has("baseline")
          ? undefined
          : themeScript;
        return route.fulfill({
          contentType: "text/html",
          headers: {
            "Content-Security-Policy": buildPublicSessionContentSecurityPolicy(script),
          },
          body: renderPublicSessionDocument({
            title: "Shared conversation",
            messages: [],
            truncated: false,
            isLatest: false,
            latestUrl: "/anonymous-theme-reader",
            cardUrl: new URL("share/card.png", suite.server.baseUrl).href,
            assetBasePath: "",
            themeScript: script,
          }),
        });
      });
      const colors = () =>
        page.locator(".reader").evaluate((reader) => {
          const style = getComputedStyle(reader);
          const primaryStyle = getComputedStyle(reader.querySelector(".button.primary")!);
          return {
            background: getComputedStyle(document.body).backgroundColor,
            text: style.color,
            accent: style.getPropertyValue("--accent").trim(),
            buttonBackground: primaryStyle.backgroundColor,
            buttonText: primaryStyle.color,
          };
        });
      await page.goto(`${suite.server.baseUrl}anonymous-theme-reader?baseline`);
      const light = await colors();
      await page.emulateMedia({ colorScheme: "dark" });
      const dark = await colors();
      expect(dark.background).not.toBe(light.background);
      await page.goto(`${suite.server.baseUrl}anonymous-theme-reader`);
      expect(await colors()).toEqual(dark);
      await page.emulateMedia({ colorScheme: "light" });
      await expect.poll(colors).toEqual(light);
      await page.evaluate(
        (key) =>
          localStorage.setItem(
            key,
            JSON.stringify({ theme: "absolutely", themeMode: "dark", accent: "theme" }),
          ),
        controlUiBundledSettingsStorageKey(suite.server.baseUrl),
      );
      await page.reload();
      const button = await page.evaluate(resolveRenderedColors, {
        background: (await colors()).buttonBackground,
        text: (await colors()).buttonText,
      });
      const luminances = [button.background!, button.text!]
        .map(({ red, green, blue, alpha }) => {
          expect(alpha).toBe(1);
          const linear = [red, green, blue].map((channel) => {
            const value = channel / 255;
            return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
          });
          return linear[0]! * 0.2126 + linear[1]! * 0.7152 + linear[2]! * 0.0722;
        })
        .toSorted((a, b) => a - b);
      expect((luminances[1]! + 0.05) / (luminances[0]! + 0.05)).toBeGreaterThanOrEqual(4.5);
    });
  });

  it("uses the native palette for the canonical loading canvas", async () => {
    const index = await fetch(suite.server.baseUrl).then((response) => response.text());
    const themeScript = index.match(
      /<script\b[^>]*\bid="openclaw-boot"[^>]*>([\s\S]*?)<\/script>/u,
    )?.[1];
    expect(themeScript).toBeDefined();
    await suite.withPage({ ...browserOptions, colorScheme: "light" }, async ({ page }) => {
      await page.addInitScript(() => {
        Object.assign(window, {
          __OPENCLAW_NATIVE_EMBED__: { platform: "ios", formFactor: "phone" },
        });
      });
      await page.route("**/native-theme-reader", (route) =>
        route.fulfill({
          status: 404,
          contentType: "text/html",
          body: renderPublicSessionDocument({
            title: "Conversation unavailable",
            messages: [],
            truncated: false,
            latestUrl: "/native-theme-reader",
            cardUrl: new URL("share/card.png", suite.server.baseUrl).href,
            entryUrl: buildControlUiSessionEntryUrl("/chat/main/~key/native-theme-reader", ""),
            assetBasePath: "",
            unavailable: true,
            themeScript,
          }),
        }),
      );
      await page.goto(`${suite.server.baseUrl}native-theme-reader`);
      const canvas = await page
        .locator("[data-public-unavailable]")
        .evaluate((element) => getComputedStyle(element).backgroundColor);
      const native = await page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue("--bg-content").trim(),
      );
      const colors = await page.evaluate(resolveRenderedColors, { canvas, native });
      expect(colors.native?.alpha).toBe(1);
      expect(colors.canvas).toEqual(colors.native);
    });
  });

  it.each([
    { theme: "rose", inherited: false },
    { theme: "rose", inherited: true },
    { theme: "user/mode-fixture", inherited: false },
  ])(
    "replays a real $theme writer (inherited: $inherited) into the first canonical frame in a never-applied system mode",
    async ({ theme, inherited }) => {
      const prefs = { theme, themeMode: "system", ...(inherited ? {} : { accent: "#00ff00" }) };
      const definition = createThemeDefinitionFixture({
        light: createThemePaletteFixture({ background: "#f5f1ed", foreground: "#201f23" }),
      });
      const descriptor: ThemeDescriptor = {
        id: "user/mode-fixture",
        name: definition.name,
        description: definition.description,
        source: "user",
        modes: ["light", "dark"],
      };
      const catalog = {
        themes: [...BUILTIN_THEMES, descriptor],
        theme: descriptor,
        definition,
        current: {
          id: descriptor.id,
          mode: "system",
          scope: "profile",
          overrides: { id: descriptor.id },
        },
      };
      const response = configResponse({ ui: { prefs } }, "never-applied-mode");
      const profile = {
        status: "ok",
        entries: {
          "ui.theme": prefs.theme,
          "ui.themeMode": prefs.themeMode,
          ...(inherited ? {} : { "ui.accent": "#00ff00" }),
        },
      };
      const tokens = [
        "--bg",
        "--bg-content",
        "--bg-muted",
        "--bg-elevated",
        "--panel",
        "--text",
        "--accent",
        "--accent-foreground",
        "--primary",
        "--primary-foreground",
        "--ring",
        "--link",
        "--link-on-tint",
      ];
      const readColors = (page: Page) =>
        page.evaluate((names) => {
          const styles = getComputedStyle(document.documentElement);
          return Object.fromEntries(
            names.map((name) => [name, styles.getPropertyValue(name).trim()]),
          );
        }, tokens);
      const install = async (page: Page, initialSeam = "#00ff00", gate?: Promise<void>) => {
        await installMockGateway(page, {
          ...scenario,
          methodResponses: {
            "config.get": response,
            "users.prefs.get": profile,
            "themes.list": catalog,
            "themes.get": catalog,
          },
        });
        let seamColor: string | undefined = initialSeam;
        await page.route("**/control-ui-config.json", async (route) => {
          await gate;
          await route.fulfill({
            contentType: "application/json",
            body: JSON.stringify({ basePath: "/", seamColor }),
          });
        });
        return async (next: string | undefined) => {
          seamColor = next;
          await evaluateControlUiContext(page, (app) => app.config.refresh());
        };
      };
      const expected = await suite.withPage(
        { ...browserOptions, colorScheme: "light" },
        async ({ page }) => {
          const setSeam = await install(page);
          await page.goto(`${suite.server.baseUrl}chat`);
          await ready(page);
          await setSeam("#00ff00");
          await page.waitForFunction(
            (themeId) => document.documentElement.dataset.themeId === themeId,
            theme,
          );
          await expect
            .poll(() => readColors(page).then((colors) => colors["--accent"]))
            .toBe("#00ff00");
          return page.evaluate(resolveRenderedColors, await readColors(page));
        },
      );

      await suite.withPage(
        { ...browserOptions, colorScheme: "dark" },
        async ({ context, page }) => {
          const setSeam = await install(page, inherited ? "#123456" : "#00ff00");
          await page.goto(`${suite.server.baseUrl}chat`);
          await ready(page);
          await setSeam(inherited ? "#123456" : "#00ff00");
          const key = `openclaw.control.settings.v1:${controlUiBundledGatewayUrl(suite.server.baseUrl)}:palette`;
          const waitForSaved = async (accent: string) => {
            await page.waitForFunction(
              ({ storageKey, expectedAccent, themeId }) => {
                const saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
                if (
                  saved?.theme !== themeId ||
                  saved.resolvedMode !== "dark" ||
                  saved.accentOverride !== expectedAccent ||
                  saved.colors["--accent"] !== expectedAccent
                ) {
                  return false;
                }
                const style = getComputedStyle(document.documentElement);
                return ["--primary-foreground", "--ring", "--link", "--link-on-tint"].every(
                  (token) => saved.colors[token] === style.getPropertyValue(token).trim(),
                );
              },
              { storageKey: key, expectedAccent: accent, themeId: theme },
            );
          };
          await waitForSaved(inherited ? "#123456" : "#00ff00");
          if (inherited) {
            const before = await page.evaluate(
              (storageKey) => localStorage.getItem(storageKey),
              key,
            );
            const revision = await evaluateControlUiContext(
              page,
              (app) => app.theme.appliedPalette?.revision,
            );
            await setSeam("#00ff00");
            await waitForSaved("#00ff00");
            expect(
              await page.evaluate((storageKey) => localStorage.getItem(storageKey), key),
            ).not.toBe(before);
            expect(
              await evaluateControlUiContext(page, (app) => app.theme.appliedPalette?.revision),
            ).toBe(revision);
            expect(
              await evaluateControlUiContext(page, (app) => app.theme.settings.accent),
            ).toBeUndefined();
          }
          const raw = await page.evaluate((storageKey) => localStorage.getItem(storageKey), key);
          expect(JSON.parse(raw!).resolvedMode).toBe("dark");
          await page.close();

          const reader = await context.newPage();
          await reader.emulateMedia({ colorScheme: "light" });
          await reader.addInitScript((names) => {
            const frames: Array<{
              mode?: string;
              pending: boolean;
              colors: Record<string, string>;
            }> = [];
            Reflect.set(window, "canonicalPaletteFrames", frames);
            const sample = () => {
              const canvas = document.querySelector("[data-public-unavailable]");
              if (canvas && document.body) {
                const root = document.documentElement;
                const styles = getComputedStyle(root);
                frames.push({
                  mode: root.dataset.themeMode,
                  pending: canvas.hasAttribute("data-entry-pending"),
                  colors: {
                    ...Object.fromEntries(
                      names.map((name) => [name, styles.getPropertyValue(name).trim()]),
                    ),
                    canvas: getComputedStyle(canvas).backgroundColor,
                    html: styles.backgroundColor,
                    body: getComputedStyle(document.body).backgroundColor,
                  },
                });
              }
              requestAnimationFrame(sample);
            };
            requestAnimationFrame(sample);
          }, tokens);
          const index = await fetch(suite.server.baseUrl).then((indexResponse) =>
            indexResponse.text(),
          );
          const themeScript = index.match(
            /<script\b[^>]*\bid="openclaw-boot"[^>]*>([\s\S]*?)<\/script>/u,
          )?.[1];
          expect(themeScript).toBeDefined();
          const readerPath = "/chat/main/~key/theme-mode-proof";
          const entryUrl = buildControlUiSessionEntryUrl(readerPath, "");
          const probeUrl = new URL(entryUrl + "&probe=1", suite.server.baseUrl).href;
          const probeGate = createDeferred();
          await reader.route(probeUrl, async (route) => {
            await probeGate.promise;
            await route.fulfill({ status: 401 });
          });
          await reader.route("**" + readerPath, (route) =>
            route.fulfill({
              status: 404,
              contentType: "text/html",
              headers: {
                "Content-Security-Policy": buildPublicSessionContentSecurityPolicy(themeScript),
              },
              body: renderPublicSessionDocument({
                title: "Conversation unavailable",
                messages: [],
                truncated: false,
                latestUrl: readerPath,
                cardUrl: new URL("share/card.png", suite.server.baseUrl).href,
                entryUrl,
                assetBasePath: "",
                unavailable: true,
                themeScript,
              }),
            }),
          );
          try {
            const requestedProbe = reader.waitForRequest(probeUrl);
            await reader.goto(new URL(readerPath, suite.server.baseUrl).href, {
              waitUntil: "commit",
            });
            expect((await requestedProbe).method()).toBe("GET");
            await reader.locator("[data-entry-pending]").waitFor({ state: "visible" });
            await reader.waitForFunction(
              () => Reflect.get(window, "canonicalPaletteFrames")?.length >= 2,
            );
            const frames = await reader.evaluate(
              () =>
                Reflect.get(window, "canonicalPaletteFrames") as Array<{
                  mode: string;
                  pending: boolean;
                  colors: Record<string, string>;
                }>,
            );
            expect(frames.length).toBeGreaterThan(0);
            for (const frame of frames) {
              expect(frame.mode).toBe("light");
              expect(frame.pending).toBe(true);
              const colors = await reader.evaluate(resolveRenderedColors, frame.colors);
              expect(colors).toEqual({
                ...expected,
                canvas: expected["--bg-content"],
                html: expected["--bg"],
                body: expected["--bg"],
              });
            }
            expect(
              await reader.evaluate((storageKey) => localStorage.getItem(storageKey), key),
            ).toBe(raw);
            const screenshot = await takeControlUiScreenshotFrame(
              reader,
              reader.locator("[data-public-unavailable]"),
              [],
              { animations: "disabled" },
            );
            expect(await reader.locator("[data-entry-pending]").count()).toBe(1);
            await writeFile(
              path.join(
                suite.artifactDir,
                `${theme === "rose" ? "rose" : "custom"}-${inherited ? "inherited" : "personal"}-system-never-applied-light.png`,
              ),
              screenshot.png,
            );
          } finally {
            probeGate.resolve();
            await reader.unrouteAll({ behavior: "wait" });
          }
          if (inherited) {
            const configGate = createDeferred();
            const setReaderSeam = await install(reader, "#00ff00", configGate.promise);
            try {
              const requestedConfig = reader.waitForRequest("**/control-ui-config.json");
              await reader.goto(`${suite.server.baseUrl}chat`, { waitUntil: "commit" });
              await requestedConfig;
              await twoFrames(reader);
              expect((await readColors(reader))["--accent"]).toBe("#00ff00");
              expect(
                await reader.evaluate(
                  (storageKey) =>
                    JSON.parse(localStorage.getItem(storageKey) ?? "null")?.accentOverride,
                  key,
                ),
              ).toBe("#00ff00");
            } finally {
              configGate.resolve();
            }
            await ready(reader);
            await setReaderSeam(undefined);
            const cleared = await reader.evaluate(resolveRenderedColors, await readColors(reader));
            expect(cleared["--accent"]).not.toEqual(expected["--accent"]);
            expect(
              await reader.evaluate(
                (storageKey) =>
                  JSON.parse(localStorage.getItem(storageKey) ?? "null")?.accentOverride,
                key,
              ),
            ).toBeNull();
          }
          await reader.close();
        },
      );
    },
  );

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
