import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../../test-helpers/control-ui-e2e-artifacts.ts";
import {
  takeControlUiScreenshotFrame,
  waitForControlUiFrameLayout,
} from "../../test-helpers/control-ui-e2e-screenshot.ts";
import { observeLayoutShifts } from "../../test-helpers/control-ui-layout-shift.ts";
import { rasterizeProofAnnotations } from "../../test-helpers/proof-annotations.ts";
import {
  calendarPlugin,
  describeControlUiE2e,
  inventory,
  setupPluginPage,
  setupPluginsE2e,
  server,
  teardownPluginsE2e,
  workboardDisabled,
} from "./plugins.e2e.test-support.ts";

async function selectPlugin(
  page: Page,
  gateway: Awaited<ReturnType<typeof setupPluginPage>>["gateway"],
  name: string,
  artwork = false,
) {
  await page.keyboard.press("ControlOrMeta+k");
  await page.locator(".cmd-palette__input").fill(name);
  const option = page.getByRole("option").filter({ hasText: name });
  await option.waitFor();
  const icon = artwork ? await option.locator("img").getAttribute("src") : null;
  const after = await gateway.deferNext("plugins.list");
  await option.click();
  await gateway.waitForRequest("plugins.list", { after });
  return icon;
}

describeControlUiE2e("Installed plugin from the command palette", () => {
  beforeAll(setupPluginsE2e);
  afterAll(teardownPluginsE2e);
  it.each([400, 820, 1280])(
    "keeps the selected plugin visible and its actions safe during refresh at %i px",
    async (width) => {
      const cachedPrompt = "Plan this week's meetings";
      const confirmedPrompt = "Find an opening for the planning meeting";
      const { page, gateway } = await setupPluginPage(
        { "plugins.list": inventory([{ ...calendarPlugin, recommendedPrompts: [cachedPrompt] }]) },
        {},
        { width, height: 820 },
      );
      await page.goto(server.baseUrl + "chat");
      await page.locator("openclaw-app-sidebar").waitFor({ state: "attached" });
      await gateway.waitForRequest("connect");
      await selectPlugin(page, gateway, calendarPlugin.name);
      const surface = page.locator("openclaw-plugins-page");
      const heading = surface.getByRole("heading", { name: calendarPlugin.name, exact: true });
      const summary = surface.getByText(calendarPlugin.description, { exact: true });
      const version = surface.getByText(calendarPlugin.version, { exact: true });
      const remove = surface.getByRole("button", { name: "Uninstall Calendar Plus" });
      const enabled = surface.getByRole("switch", { name: calendarPlugin.name });
      const settings = surface.getByRole("link", { name: "Settings", exact: true });
      const recommendations = surface.locator(".plugin-recommended-prompts");
      const stage = process.env.OPENCLAW_CAPTURE_UI_PROOF;
      if ((stage === "before" || stage === "after") && width === 1280) {
        const target =
          stage === "before"
            ? surface.locator(".skeleton").first().locator("../..")
            : surface.locator(".plugin-catalog-detail__hero");
        await target.waitFor();
        await page.mouse.move(2, 2);
        const frame = await takeControlUiScreenshotFrame(page, surface, [target], {
          animations: "disabled",
          elements: [target],
        });
        const dir = createControlUiE2eArtifactDir("palette-installed-" + stage);
        const annotation = {
          viewport: page.viewportSize()!,
          scale: await page.evaluate(() => devicePixelRatio),
          annotations: [
            {
              kind: "outline" as const,
              rect: frame.elements[0]!.bounds,
              text:
                stage === "before" ? "Selected plugin disappears" : "Selected plugin stays visible",
              labelAt: { x: 520, y: 430 },
              color: "#44b9ac",
            },
          ],
        };
        await writeFile(path.join(dir, stage + "-clean.png"), frame.png);
        await writeFile(
          path.join(dir, stage + "-annotated.png"),
          await rasterizeProofAnnotations(page.context().browser()!, {
            ...annotation,
            image: frame.png,
          }),
        );
      }
      await heading.waitFor();
      expect(await remove.isDisabled()).toBe(true);
      expect(await enabled.isDisabled()).toBe(true);
      expect(await settings.count()).toBe(0);
      expect(await recommendations.count()).toBe(0);
      expect(await surface.locator(".plugins-settings-breadcrumb__current").textContent()).toBe(
        calendarPlugin.name,
      );
      const layout = () =>
        Promise.all([heading, summary, version, remove].map((locator) => locator.boundingBox()));
      await waitForControlUiFrameLayout([heading, summary, version, remove]);
      const before = await layout();
      const shifts = await observeLayoutShifts(page);
      await gateway.resolveDeferred(
        "plugins.list",
        inventory([{ ...calendarPlugin, recommendedPrompts: [confirmedPrompt] }]),
      );
      await expect.poll(() => remove.isEnabled()).toBe(true);
      await settings.waitFor();
      await recommendations.getByText(confirmedPrompt, { exact: true }).waitFor();
      expect(await surface.getByText(cachedPrompt, { exact: true }).count()).toBe(0);
      await surface.getByText("calendar_create", { exact: true }).waitFor();
      await waitForControlUiFrameLayout([heading, summary, version, remove]);
      expect(await layout()).toEqual(before);
      const delta = await shifts.evaluate((s) => s.read());
      expect(delta.value, JSON.stringify(delta.entries)).toBe(0);
      await shifts.evaluate((s) => s.stop());
    },
  );
  it("retires the first selection on a switch, failed refresh, and retry with no installed row", async () => {
    const { page, gateway } = await setupPluginPage({
      "plugins.list": inventory([{ ...calendarPlugin, hasIcon: true }, workboardDisabled]),
    });
    await page.route("**/__openclaw__/plugin-icon/calendar-plus", (route) =>
      route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#246ad9"/></svg>',
      }),
    );
    await page.goto(server.baseUrl + "chat");
    await gateway.waitForRequest("connect");
    await page.locator("openclaw-app-sidebar").waitFor();
    const src = await selectPlugin(page, gateway, calendarPlugin.name, true);
    const surface = page.locator("openclaw-plugins-page");
    const first = surface.getByRole("heading", { name: calendarPlugin.name });
    await first.waitFor();
    expect(src).toMatch(/^blob:/u);
    expect(await surface.locator(".plugin-catalog-detail__icon img").getAttribute("src")).toBe(src);
    await selectPlugin(page, gateway, workboardDisabled.name);
    const second = surface.getByRole("heading", { name: workboardDisabled.name });
    await second.waitFor();
    expect(await first.count()).toBe(0);
    expect(await surface.getByText(calendarPlugin.description).count()).toBe(0);
    // Both inventory requests have identical parameters; release the retired first response first.
    await gateway.resolveDeferred("plugins.list", inventory([calendarPlugin]));
    expect(await second.isVisible()).toBe(true);
    await gateway.rejectDeferred("plugins.list", {
      code: "UNAVAILABLE",
      message: "Plugin inventory unavailable",
    });
    const error = surface.getByRole("alert");
    await error.getByText("Plugin inventory unavailable", { exact: true }).waitFor();
    expect(await second.count()).toBe(0);
    expect(await surface.getByRole("switch").count()).toBe(0);
    expect(await surface.getByRole("link", { name: "Settings", exact: true }).count()).toBe(0);
    await gateway.setMethodResponse("plugins.list", inventory([]));
    await error.getByRole("button", { name: "Try again" }).click();
    await surface.getByText("This installed plugin could not be found.").waitFor();
    expect(await second.count()).toBe(0);
  });
  it("keeps a cold direct visit on the loading skeleton until inventory arrives", async () => {
    const { page, gateway } = await setupPluginPage(
      { "plugins.list": inventory([calendarPlugin]) },
      { heldMethods: ["plugins.list"] },
    );
    await page.goto(server.baseUrl + "settings/plugins/calendar-plus");
    await gateway.waitForRequest("plugins.list");
    const surface = page.locator("openclaw-plugins-page");
    await surface.locator(".skeleton").first().waitFor();
    const heading = surface.getByRole("heading", { name: calendarPlugin.name });
    expect(await heading.count()).toBe(0);
    expect(await surface.getByRole("button", { name: "Uninstall Calendar Plus" }).count()).toBe(0);
    await gateway.resolveDeferred("plugins.list");
    await heading.waitFor();
  });
});
