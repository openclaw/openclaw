import path from "node:path";
import { expect, it } from "vitest";
import {
  createThemeDefinitionFixture,
  createThemePaletteFixture,
} from "../../../test/helpers/theme-fixture.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e-defaults.ts";
import {
  createControlUiMockBootstrapConfig,
  installControlUiMockBootstrapDocument,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Document UI preferences",
  startServerBeforeBrowser: true,
});

suite.define(() => {
  it("keeps the profile palette from the first reload frame until the catalog answers", async () => {
    await suite.withPage({ colorScheme: "light", serviceWorkers: "block" }, async ({ page }) => {
      const profileId = "theme-reader";
      const id = "user/slate";
      const entries = { "ui.theme": id, "ui.themeMode": "system" };
      const definition = createThemeDefinitionFixture({
        dark: createThemePaletteFixture({
          background: "#171717",
          card: "#171717",
          popover: "#252525",
          primary: "#efefef",
        }),
      });
      const theme = {
        id,
        name: definition.name,
        description: definition.description,
        source: "user",
        modes: ["dark"],
      };
      const catalog = {
        theme,
        definition,
        current: { id, mode: "system", scope: "profile", overrides: {} },
        themes: [theme],
      };
      const scenario = {
        presenceUsers: [{ id: profileId, name: "Reader", self: true }],
        methodResponses: { "users.prefs.get": { status: "ok", entries }, "themes.list": catalog },
        deferredMethods: ["themes.list"],
        awaitInitialRoster: false,
      };
      const gateway = await installMockGateway(page, scenario);
      await installControlUiMockBootstrapDocument(page, {
        ...createControlUiMockBootstrapConfig(scenario),
        preferences: { profileId, entries, config: {} },
      });
      await page.addInitScript(() => {
        const frames = new Set<string>();
        Reflect.set(window, "paletteFrames", frames);
        const sample = () => {
          if (document.body) {
            const root = document.documentElement;
            const style = getComputedStyle(root);
            frames.add(
              [
                root.dataset.theme,
                ...["--bg", "--popover", "--primary"].map((key) =>
                  style.getPropertyValue(key).trim(),
                ),
              ].join(":"),
            );
          }
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      });
      await page.goto(`${suite.server.baseUrl}chat/main/dashboard/theme-reader`);
      await gateway.waitForRequest("themes.list");
      await gateway.resolveDeferred("themes.list", catalog);
      await page.locator('html[data-theme="custom"]').waitFor();
      await page.reload();
      await gateway.waitForRequest("themes.list");
      await page.waitForFunction(() => Reflect.get(window, "paletteFrames").size > 0);
      expect(await page.evaluate(() => Array.from(Reflect.get(window, "paletteFrames")))).toEqual([
        "custom:#171717:#252525:#efefef",
      ]);
      await gateway.resolveDeferred("themes.list", {
        ...catalog,
        definition: createThemeDefinitionFixture({
          dark: createThemePaletteFixture({ background: "#242424" }),
        }),
      });
      await page.waitForFunction(
        () =>
          getComputedStyle(document.documentElement).getPropertyValue("--bg").trim() === "#242424",
      );
      await installControlUiMockBootstrapDocument(page, {
        ...createControlUiMockBootstrapConfig(scenario),
        preferences: { profileId: "another-reader", entries, config: {} },
      });
      await page.route("**/*.js*", (route) =>
        route.request().url().includes("theme-boot") ? route.continue() : route.abort(),
      );
      await page.reload({ waitUntil: "commit" });
      await page.waitForFunction(() => Reflect.get(window, "paletteFrames")?.size > 0);
      expect(await page.locator("html").getAttribute("data-theme")).toBe("light");
    });
  });

  it.each(["confirmed", "failed"] as const)(
    "keeps the document profile's theme while the Gateway confirms the viewer (%s)",
    async (outcome) => {
      await suite.withPage(
        { colorScheme: "dark", viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
        async ({ page }) => {
          const profileId = "synthetic-pending-viewer";
          const config = { ui: { prefs: { sidebarEntries: ["route:cron"] } } };
          const liveConfig = { ui: { prefs: { ...config.ui.prefs, locale: "de" } } };
          const entries = { "ui.theme": "phosphor", "ui.themeMode": "dark" };
          const scenario = {
            authMethod: "trusted-proxy" as const,
            authMode: "trusted-proxy" as const,
            awaitInitialRoster: false,
            deferredMethods: ["users.self"],
            historyMessages: [{ role: "assistant", content: "Pending viewer ready." }],
            featureMethods: [...defaultControlUiFeatureMethods, "config.get"],
            methodResponses: {
              "config.get": {
                config: liveConfig,
                runtimeConfig: liveConfig,
                hash: "pending-viewer",
              },
              "users.prefs.get": { status: "ok", entries },
            },
          };
          const gateway = await installMockGateway(page, scenario);
          const bootstrap = {
            ...createControlUiMockBootstrapConfig(scenario),
            preferences: { profileId, config, entries },
          };
          await page.route("**/control-ui-config.json", (route) =>
            route.fulfill({ json: bootstrap }),
          );
          await installControlUiMockBootstrapDocument(page, bootstrap);
          await page.addInitScript(() => {
            const gatewayUrl = `ws://${location.host}`;
            localStorage.setItem(
              `openclaw.control.settings.v1:${gatewayUrl}`,
              JSON.stringify({ gatewayUrl, theme: "phosphor", themeMode: "dark" }),
            );
            const frames: string[] = [];
            Reflect.set(window, "pendingViewerThemes", frames);
            const sample = () => {
              const theme = document.documentElement.dataset.theme;
              if (theme && frames.at(-1) !== theme) {
                frames.push(theme);
              }
              requestAnimationFrame(sample);
            };
            requestAnimationFrame(sample);
          });
          await page.goto(`${suite.server.baseUrl}chat/main/dashboard/synthetic-pending-viewer`);
          await page.getByText("Pending viewer ready.", { exact: true }).waitFor();
          await gateway.waitForRequest("users.self");
          await gateway.waitForRequest("config.get");
          await page.waitForTimeout(300);
          if (outcome === "confirmed") {
            await gateway.resolveDeferred("users.self", {
              profile: { id: profileId, displayName: "Pending Viewer", emails: [], updatedAt: 1 },
            });
            await gateway.waitForRequest("users.prefs.get");
          } else {
            await gateway.rejectDeferred("users.self", {
              code: "UNAVAILABLE",
              message: "Synthetic identity read failure",
            });
          }
          await page.locator("html[lang='de']").waitFor();
          await page.waitForTimeout(300);
          expect(await page.evaluate(() => Reflect.get(window, "pendingViewerThemes"))).toEqual(
            outcome === "confirmed" ? ["phosphor"] : expect.arrayContaining(["phosphor"]),
          );
        },
      );
    },
  );

  it("paints document preferences before hello, skips boot reads, and refreshes a sibling-tab change", async () => {
    await suite.withPage(
      { viewport: { width: 1440, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const profileId = "synthetic-bootstrap-operator";
        const config = {
          ui: { prefs: { locale: "de", themeMode: "dark" } },
          tts: null as { maxTextLength: number } | null,
        };
        const entries = {
          "ui.theme": "claw",
          "ui.themeMode": "light",
          "ui.railShortcuts": ["route:sessions"],
        };
        const scenario = {
          authMethod: "trusted-proxy" as const,
          authMode: "trusted-proxy" as const,
          awaitInitialRoster: false,
          heldMethods: ["connect"],
          presenceUsers: [{ id: profileId, self: true }],
          historyMessages: [{ role: "assistant", content: "Synthetic speech preview." }],
          featureMethods: [...defaultControlUiFeatureMethods, "config.get", "tts.speak"],
          methodResponses: {
            "config.get": { config, runtimeConfig: config, hash: "synthetic-config" },
            "users.prefs.get": { status: "ok", entries },
          },
        };
        const gateway = await installMockGateway(page, scenario);
        const bootstrap = {
          ...createControlUiMockBootstrapConfig(scenario),
          preferences: { profileId, config, entries },
        };
        await page.route("**/control-ui-config.json", (route) =>
          route.fulfill({ json: bootstrap }),
        );
        await installControlUiMockBootstrapDocument(page, bootstrap);
        await page.goto(`${suite.server.baseUrl}chat/main/dashboard/synthetic-preferences`);
        await gateway.waitForRequest("connect");
        await page.locator("html[data-theme-mode='light']").waitFor();
        await page.locator("html[lang='de']").waitFor();
        expect(await gateway.getRequests("config.get")).toHaveLength(0);
        expect(await gateway.getRequests("users.prefs.get")).toHaveLength(0);
        await page.screenshot({ path: path.join(suite.artifactDir, "before-hello.png") });
        await gateway.resolveDeferred("connect");
        await gateway.waitForRequest("sessions.messages.subscribe");
        await page.locator(".agent-chat__composer-combobox textarea").waitFor();
        await page.getByText("Synthetic speech preview.", { exact: true }).waitFor();
        const readAloud = page.locator(".chat-read-aloud-btn");
        expect(await readAloud.count()).toBe(0);
        expect(await gateway.getRequests("config.get")).toHaveLength(0);
        expect(await gateway.getRequests("users.prefs.get")).toHaveLength(0);
        await gateway.setMethodResponse("users.prefs.get", {
          status: "ok",
          entries: { ...entries, "ui.themeMode": "dark" },
        });
        await gateway.emitGatewayEvent("users.prefs.changed", { profileId });
        await gateway.waitForRequest("users.prefs.get");
        await page.locator("html[data-theme-mode='dark']").waitFor();
        expect(await evaluateControlUiContext(page, (app) => app.theme.settings.themeMode)).toBe(
          "dark",
        );
        config.tts = { maxTextLength: 4096 };
        await gateway.emitGatewayEvent("config.changed", {});
        await readAloud.waitFor({ state: "attached" });
        expect(await gateway.getRequests("config.get")).toHaveLength(0);
        config.tts = null;
        await gateway.emitGatewayEvent("config.changed", {});
        await readAloud.waitFor({ state: "detached" });
        expect(await gateway.getRequests("config.get")).toHaveLength(0);
      },
    );
  });
});
