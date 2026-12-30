import { expect, it } from "vitest";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import {
  controlUiBundledSettingsStorageKey,
  installMockGateway,
  waitForControlUiSettingsTakeover,
} from "../test-helpers/control-ui-e2e.ts";
import { polledAttribute, polledCount, polledText } from "./chat-presentation.test-support.ts";
import {
  configProof,
  configSnapshot,
  settingsPageOptions,
} from "./config-composer-fixtures.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI accent selection",
});
const { capture } = configProof("appearance-accent-selection");

suite.define(() => {
  it("keeps the theme default first and reveals its reset icon only for overrides", async () => {
    await suite.withPage(settingsPageOptions, async ({ page }) => {
      const config = { ui: { prefs: { locale: "en" } } };
      const gateway = await installMockGateway(page, {
        presenceUsers: [{ id: "appearance-user", name: "Appearance User", self: true }],
        methodResponses: {
          "config.get": configSnapshot(config, "appearance-accent", true),
          "users.prefs.get": { status: "ok", entries: {} },
          "users.prefs.set": { status: "ok" },
        },
      });
      const response = await page.goto(`${suite.server.baseUrl}settings/appearance`);
      expect(response?.status()).toBe(200);
      await waitForControlUiSettingsTakeover(page);

      const accentSection = page.locator("#settings-appearance-accent");
      const swatches = accentSection.locator(".settings-accent-swatch");
      const defaultSwatch = accentSection.locator('[data-accent-preset="default"]');
      const coralSwatch = accentSection.locator('[data-accent-preset="coral"]');
      const expectSelection = async (preset: "coral" | "default", resets: number) => {
        await polledAttribute(defaultSwatch, "aria-pressed").toBe(String(preset === "default"));
        await polledAttribute(coralSwatch, "aria-pressed").toBe(String(preset === "coral"));
        await polledCount(defaultSwatch.locator(".settings-accent-swatch__reset")).toBe(resets);
      };
      const storedSettings = () =>
        page.evaluate(
          (key) => JSON.parse(localStorage.getItem(key) ?? "{}"),
          controlUiBundledSettingsStorageKey(suite.server.baseUrl),
        );
      const selectAccent = async (preset: "coral" | "default", accent: string | null) => {
        const after = await gateway.deferNext("users.prefs.set");
        await accentSection.locator(`[data-accent-preset="${preset}"]`).click();
        const request = await gateway.waitForRequest("users.prefs.set", { after });
        expect(request.params).toEqual({ entries: { "ui.accent": accent } });
        await gateway.setMethodResponse("users.prefs.get", {
          status: "ok",
          entries: accent === null ? {} : { "ui.accent": accent },
        });
        await gateway.resolveDeferred("users.prefs.set");
      };
      await accentSection.scrollIntoViewIfNeeded();
      expect(await swatches.first().getAttribute("data-accent-preset")).toBe("default");
      await expectSelection("default", 0);
      expect(
        await page
          .getByRole("group", { name: "Theme", exact: true })
          .getAttribute("id", { timeout: 2000 }),
      ).toBe("local.theme");
      await capture(page, "theme-default-selected.png");

      await selectAccent("coral", "#ff8066");

      await expectSelection("coral", 1);
      await expect
        .poll(() =>
          page.evaluate(() =>
            getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(),
          ),
        )
        .toBe("#ff8066");
      await polledText(accentSection.locator("#settings-accent-status")).toContain("Coral");
      await expect.poll(storedSettings).toMatchObject({ accent: "#ff8066" });
      await capture(page, "coral-selected-with-reset.png");

      await selectAccent("default", null);
      await expectSelection("default", 0);
      await expect.poll(storedSettings).not.toHaveProperty("accent");
    });
  });

  it("keeps a personal accent on reload and resets to the new Gateway default", async () => {
    await suite.withPage(settingsPageOptions, async ({ page }) => {
      const defaults = (accent: string, hash: string) => {
        const prefs = { accent, themeMode: "light", locale: "en" };
        return configSnapshot({ ui: { prefs } }, hash, true);
      };
      const updated = defaults("#52c99a", "updated");
      const gateway = await installMockGateway(page, {
        presenceUsers: [{ id: "appearance-user", name: "Appearance User", self: true }],
        methodResponses: { "config.get": defaults("#5b9cf6", "initial") },
      });
      const expectAppearance = async (accent: string) => {
        await expect
          .poll(() =>
            page.evaluate(() => {
              const root = document.documentElement;
              return {
                accent: getComputedStyle(root).getPropertyValue("--accent").trim(),
                mode: root.dataset.themeMode,
              };
            }),
          )
          .toEqual({ accent, mode: "light" });
      };
      const expectWrites = async (accent?: string | null) => {
        const writes = await gateway.getRequests("users.prefs.set");
        expect(writes.map((request) => request.params)).toEqual(
          accent === undefined ? [] : [{ entries: { "ui.accent": accent } }],
        );
        for (const method of ["config.patch", "config.set", "config.apply", "themes.set"]) {
          expect(await gateway.getRequests(method), method).toHaveLength(0);
        }
      };
      const reload = async () => {
        await page.reload();
        await waitForControlUiSettingsTakeover(page);
        await gateway.waitForRequest("users.prefs.get");
        await expect
          .poll(() =>
            evaluateControlUiContext(
              page,
              (app) => app.runtimeConfig.state.configSnapshot?.appliedConfigHash,
            ),
          )
          .toBe(updated.hash);
      };

      await page.goto(`${suite.server.baseUrl}settings/appearance`);
      await waitForControlUiSettingsTakeover(page);
      await expectAppearance("#5b9cf6");
      await page.locator('[data-accent-preset="coral"]').click();
      await gateway.waitForRequest("users.prefs.set");
      await expectAppearance("#ff8066");
      await expectWrites("#ff8066");

      await gateway.setMethodResponse("config.get", updated);
      await page.addInitScript((key) => {
        const settings: Record<string, unknown> = JSON.parse(localStorage.getItem(key) ?? "{}");
        delete settings.accent;
        localStorage.setItem(key, JSON.stringify(settings));
      }, controlUiBundledSettingsStorageKey(suite.server.baseUrl));
      await reload();
      await expectAppearance("#ff8066");
      await expectWrites();
      await page.locator('[data-accent-preset="default"]').click();
      await gateway.waitForRequest("users.prefs.set");
      await expectAppearance("#52c99a");
      await expectWrites(null);

      await reload();
      await expectAppearance("#52c99a");
      await expectWrites();
    });
  });
});
