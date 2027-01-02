import type { SkillsWorkshopListResult } from "@openclaw/gateway-protocol";
import type { Page } from "playwright";
import { assert, expect, it } from "vitest";
import { pathForRoute, type RouteId } from "../app-route-paths.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { captureControlUiE2eFailureDiagnostics } from "../test-helpers/control-ui-e2e-diagnostics.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { installControlUiE2eRendererStallProbe } from "../test-helpers/control-ui-e2e-renderer-stall.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
  waitForControlUiRoute,
} from "../test-helpers/control-ui-e2e.ts";
import { createIosNativeDeviceSettingsSnapshot } from "../test-helpers/native-device-settings.ts";
import { selectAgentFileWorkspace } from "./agent-file-lifecycle.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import {
  createNativeEmbedLayoutMethodResponses,
  installExistingNativeDeviceSettings,
} from "./native-embed-fixtures.test-support.ts";
import { installNativeEmbed, installNativeWebChrome } from "./native-nav.test-support.ts";
import { expectAbsent } from "./workspace-terminal.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI native embed settings E2E" });
const routes = [
  "custodian",
  "profile",
  "appearance",
  "notifications",
  "device",
  "device-permissions",
  "connection",
  "channels",
  "communications",
  "talk",
  "devices",
  "cloud-workers",
  "agents",
  "model-providers",
  "search",
  "plugin-settings",
  "skill-settings",
  "mcp",
  "memory",
  "automation",
  "security",
  "secrets",
  "approvals",
  "infrastructure",
  "labs",
  "advanced",
  "debug",
  "logs",
  "updates",
  "about",
  "skills",
  "cron",
] as const satisfies readonly RouteId[];
const viewports = [
  { width: 375, height: 812, formFactor: "phone" },
  { width: 390, height: 844, formFactor: "phone" },
  { width: 1024, height: 1366, formFactor: "pad" },
] as const;

let layoutPage: Page | undefined;

async function getLayoutPage(viewport: (typeof viewports)[number], colorScheme: "light" | "dark") {
  if (!layoutPage) {
    const context = await suite.newBrowserContext({
      viewport,
      colorScheme,
      hasTouch: true,
      locale: "en-US",
      serviceWorkers: "block",
    });
    layoutPage = await context.newPage();
    const page = layoutPage;
    await installControlUiE2eRendererStallProbe(page);
    await installNativeEmbed(page, { platform: "ios", formFactor: viewport.formFactor });
    await installExistingNativeDeviceSettings(page);
    const methodResponses = createNativeEmbedLayoutMethodResponses();
    await installMockGateway(page, {
      methodResponses,
      featureMethods: [
        ...defaultControlUiFeatureMethods,
        ...Object.keys(methodResponses),
        "secrets.store.set",
        "secrets.store.delete",
      ],
      operatorScopes: [
        "operator.admin",
        "operator.read",
        "operator.write",
        "operator.approvals",
        "operator.pairing",
      ],
    });
    await page.goto(new URL("/settings", suite.server.baseUrl).toString());
    await waitForControlUiRoute(page, { routeId: "settings" });
  }
  const page = layoutPage;
  await page.setViewportSize(viewport);
  await page.emulateMedia({ colorScheme });
  await page.evaluate((formFactor) => {
    localStorage.clear();
    sessionStorage.clear();
    Object.assign(window, { __OPENCLAW_NATIVE_EMBED__: { platform: "ios", formFactor } });
  }, viewport.formFactor);
  await evaluateControlUiContext(page, (context) => {
    context.theme.setMode("system");
    context.navigate("about");
  });
  await waitForControlUiRoute(page, { routeId: "about" });
  await expect.poll(() => page.locator("html").getAttribute("data-theme")).toBe(colorScheme);
  return page;
}

suite.define(() => {
  it("marks the linked setting after a jump inside the iOS app", async () => {
    const context = await suite.newBrowserContext({
      viewport: viewports[1],
      hasTouch: true,
      locale: "en-US",
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    await installNativeEmbed(page, { platform: "ios", formFactor: "phone" });
    await page.addInitScript((snapshot) => {
      Object.assign(window, {
        __OPENCLAW_NATIVE_DEVICE_SETTINGS__: snapshot,
        webkit: {
          messageHandlers: {
            openclawDeviceSettings: { postMessage: () => Promise.resolve(snapshot) },
          },
        },
      });
    }, createIosNativeDeviceSettingsSnapshot());
    await installMockGateway(page);
    await page.goto(new URL(pathForRoute("notifications"), suite.server.baseUrl).toString());

    await page.getByRole("button", { name: "Open This iPhone", exact: true }).click();

    await waitForControlUiRoute(page, { routeId: "device" });
    const row = page.locator('[id="device.app.notificationsEnabled"]');
    await expect.poll(() => row.getAttribute("data-settings-arrival"), { timeout: 5000 }).toBe("");
    expect(await row.evaluate((element) => element === document.activeElement)).toBe(true);
    await page
      .locator(".native-embed-header openclaw-settings-save-indicator")
      .waitFor({ state: "attached" });
    expect(await page.locator("openclaw-settings-save-indicator").count()).toBe(1);
  });

  for (const destination of [
    { from: "memory", route: "memory-import", title: "Import memory", tab: "Settings" },
    { from: "skills", route: "plugins", title: "Customize", tab: "Plugins" },
    { from: "skills", route: "skill-workshop", title: "Skill workshop", tab: "Skill workshop" },
  ] as const) {
    it(`returns from embedded ${destination.route} through its page link and direct entry`, async () => {
      await suite.withPage(
        { viewport: { width: 375, height: 812 }, hasTouch: true, serviceWorkers: "block" },
        async ({ page }) => {
          await installNativeEmbed(page, { platform: "ios", formFactor: "phone" });
          await installMockGateway(page, {
            operatorScopes: ["operator.admin", "operator.read", "operator.write"],
            methodResponses: {
              "doctor.memory.status": {
                agentId: "main",
                provider: "none",
                embedding: { ok: false, checked: false },
              },
              "migrations.memory.plan": {
                agentId: "main",
                workspace: "/tmp/synthetic-workspace",
                providers: [],
              },
            },
          });
          await page.goto(new URL(pathForRoute(destination.from), suite.server.baseUrl).toString());
          await waitForControlUiRoute(page, { routeId: destination.from });
          if (destination.from === "memory") {
            await page.getByRole("tab", { name: destination.tab, exact: true }).click();
            const importLink = page.getByRole("link", { name: /^Import memory/u });
            expect(await importLink.getAttribute("href")).toBe("/memory-import?agent=main");
            await importLink.click();
          } else {
            await page.getByRole("tab", { name: destination.tab, exact: true }).click();
          }
          await waitForControlUiRoute(page, { routeId: destination.route });
          const header = page.locator(".native-embed-header");
          await header.getByRole("heading", { name: destination.title, exact: true }).waitFor();
          expect(await page.locator(".shell-nav, openclaw-app-topbar").count()).toBe(0);
          await header.getByRole("button", { name: "Back", exact: true }).click();
          await waitForControlUiRoute(page, {
            routeId: destination.from,
            pathname:
              destination.from === "memory"
                ? "/settings/memory/settings"
                : pathForRoute(destination.from),
          });
          if (destination.from === "memory") {
            await page
              .getByRole("tab", { name: destination.tab, exact: true, selected: true })
              .waitFor();
          }

          await page.goto(
            new URL(pathForRoute(destination.route), suite.server.baseUrl).toString(),
          );
          await waitForControlUiRoute(page, { routeId: destination.route });
          await header.getByRole("heading", { name: destination.title, exact: true }).waitFor();
          await header.getByRole("button", { name: "Back", exact: true }).click();
          const parent = destination.from === "memory" ? "memory" : "settings";
          await waitForControlUiRoute(page, { routeId: parent, pathname: pathForRoute(parent) });
          if (parent === "memory") {
            await header.getByRole("button", { name: "Back", exact: true }).click();
            await waitForControlUiRoute(page, { routeId: "settings", pathname: "/settings" });
          }
        },
      );
    });
  }

  it("lists the chosen agent's learned skills in embedded Skill workshop", async () => {
    await suite.withPage(
      { viewport: { width: 390, height: 844 }, hasTouch: true, serviceWorkers: "block" },
      async ({ page }) => {
        await installNativeEmbed(page, { platform: "ios", formFactor: "phone" });
        const learned = (agentId: string): SkillsWorkshopListResult => ({
          agentId,
          mode: "auto",
          root: `/tmp/synthetic-workshop/${agentId}`,
          skills: [
            {
              name: `${agentId}-checklist`,
              description: "Synthetic learned skill",
              files: ["SKILL.md"],
              sizeBytes: 30,
              updatedAtMs: Date.now(),
              useCount: 1,
            },
          ],
          archived: [],
          drafts: [],
        });
        await installMockGateway(page, {
          operatorScopes: ["operator.admin", "operator.read"],
          featureMethods: [
            ...defaultControlUiFeatureMethods,
            "skills.workshop.list",
            "skills.workshop.changes",
          ],
          methodResponses: {
            "agents.list": {
              agents: [
                { id: "main", name: "Main" },
                { id: "research", name: "Research" },
              ],
              defaultId: "main",
              mainKey: "main",
              scope: "agent",
            },
            "skills.workshop.list": {
              cases: ["main", "research"].map((agentId) => ({
                match: { agentId },
                response: learned(agentId),
              })),
            },
            "skills.workshop.changes": { changes: [] },
          },
        });
        await page.goto(new URL(pathForRoute("skill-workshop"), suite.server.baseUrl).toString());
        const skills = page.locator(".sw-row__name");
        await expect.poll(() => skills.allTextContents()).toEqual(["main-checklist"]);
        await selectAgentFileWorkspace(page, "Research");
        await expect.poll(() => skills.allTextContents()).toEqual(["research-checklist"]);

        await evaluateControlUiContext(page, (context) => context.navigate("agents"));
        await waitForControlUiRoute(page, { routeId: "agents" });
        await expect
          .poll(() => page.locator(".settings-sidebar__agent .agent-select__label").textContent())
          .toBe("Main");
      },
    );
  });

  it("keeps embedded Back and settings navigation usable while offline", async () => {
    await suite.withPage(
      { viewport: { width: 375, height: 812 }, hasTouch: true, serviceWorkers: "block" },
      async ({ page }) => {
        await installNativeEmbed(page, { platform: "ios", formFactor: "phone" });
        const gateway = await installMockGateway(page, {
          operatorScopes: ["operator.admin", "operator.read"],
        });
        await page.goto(new URL("settings/talk", suite.server.baseUrl).toString());
        await waitForControlUiRoute(page, { routeId: "talk" });
        await page.locator(".native-embed-header__back").waitFor();
        await gateway.setOnline(false);
        await expect
          .poll(() => page.evaluate(() => window.openclawControlUi?.snapshot().gatewayPhase))
          .toBe("reconnecting");
        expect(await page.locator("#control-ui-main").getAttribute("inert")).toBeNull();
        const outlet = page.locator("openclaw-router-outlet");
        expect(await outlet.getAttribute("inert")).toBeNull();
        expect(await outlet.getAttribute("aria-disabled")).toBeNull();
        await page.locator(".native-embed-header__back").click();
        await waitForControlUiRoute(page, { routeId: "settings", pathname: "/settings" });
        await page
          .locator(".native-embed-header")
          .getByText("Reconnecting", { exact: true })
          .waitFor();
        await page.locator('.settings-embed-list a[href="/settings/appearance"]').click();
        await waitForControlUiRoute(page, { routeId: "appearance" });
        await page.locator(".native-embed-header__back").click();
        await waitForControlUiRoute(page, { routeId: "settings" });
      },
    );
  });

  it("searches the embedded settings list and clears a search with no results", async () => {
    await suite.withPage(
      { viewport: { width: 390, height: 844 }, hasTouch: true, serviceWorkers: "block" },
      async ({ page }) => {
        await installNativeEmbed(page, { platform: "ios", formFactor: "phone" });
        await installMockGateway(page, { operatorScopes: ["operator.admin", "operator.read"] });
        await page.goto(new URL("settings", suite.server.baseUrl).toString());
        await waitForControlUiRoute(page, { routeId: "settings" });
        const list = page.locator(".settings-embed-list");
        const search = list.getByRole("searchbox", { name: "Search settings", exact: true });
        expect(
          await search.evaluate((input) => Number.parseFloat(getComputedStyle(input).fontSize)),
        ).toBeGreaterThanOrEqual(16);
        await search.fill("zzzz");
        await list.getByRole("button", { name: "Clear settings search" }).last().click();
        expect(await search.inputValue()).toBe("");
        await search.fill("appearance");
        await list.locator('a[href="/settings/appearance"]').click();
        await waitForControlUiRoute(page, { routeId: "appearance" });
        await page.locator(".native-embed-header__back").click();
        await waitForControlUiRoute(page, { routeId: "settings" });
        await list.locator('a[href="/settings/appearance"]').waitFor();
        expect(await search.inputValue()).toBe("appearance");
        expect(await list.locator('a[href="/settings/channels"]').count()).toBe(0);
      },
    );
  });

  it("keeps native device capability visibility and overrides native web chrome", async () => {
    await suite.withPage(
      { viewport: { width: 375, height: 812 }, hasTouch: true, serviceWorkers: "block" },
      async ({ page }) => {
        await installNativeWebChrome(page);
        await installNativeEmbed(page, { platform: "macos", formFactor: "phone" });
        await installExistingNativeDeviceSettings(page);
        await installMockGateway(page, { operatorScopes: ["operator.read"] });
        await page.goto(new URL("settings", suite.server.baseUrl).toString());
        await waitForControlUiRoute(page, { routeId: "settings" });
        await waitForControlUiGatewayReady(page);
        const list = page.locator(".settings-embed-list");
        await list.locator('a[href="/settings/device"]').waitFor();
        expect(await list.locator('a[href="/settings/security"]').count()).toBe(0);
        for (const route of ["device", "device-permissions", "talk", "updates"] as const) {
          await list.locator(`a[href="${pathForRoute(route)}"]`).click();
          await waitForControlUiRoute(page, { routeId: route });
          await expectAbsent(page, [
            ".shell-nav, openclaw-app-topbar, openclaw-macos-titlebar-controls",
          ]);
          expect(
            await page
              .locator("main.content")
              .evaluate((main) => main.scrollWidth <= main.clientWidth),
          ).toBe(true);
          expect(
            await page
              .locator(
                'input:not([type="hidden"], [type="checkbox"], [type="radio"]), select, textarea',
              )
              .evaluateAll((fields) =>
                fields
                  .filter((field) => field.getBoundingClientRect().width > 0)
                  .every((field) => Number.parseFloat(getComputedStyle(field).fontSize) >= 16),
              ),
          ).toBe(true);
          await page.locator(".native-embed-header__back").click();
          await waitForControlUiRoute(page, { routeId: "settings" });
        }
      },
    );
  });
  it("preserves normal desktop chrome without an embed host", async () => {
    await suite.withPage(
      { viewport: { width: 1440, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        await installMockGateway(page, { operatorScopes: ["operator.admin", "operator.read"] });
        await page.goto(new URL("settings/appearance", suite.server.baseUrl).toString());
        await waitForControlUiRoute(page, { routeId: "appearance" });
        await page.locator(".shell--settings .settings-sidebar").waitFor();
        expect(await page.locator(".shell-nav").isVisible()).toBe(true);
        expect(await page.locator("openclaw-app-topbar").count()).toBe(1);
        await expectAbsent(page, [
          ".shell--embed, .native-embed-header, html.openclaw-native-embed",
        ]);
      },
    );
  });
  for (const viewport of viewports) {
    for (const colorScheme of ["light", "dark"] as const) {
      it(`renders settings at ${viewport.width}px in ${colorScheme}`, async () => {
        const page = await getLayoutPage(viewport, colorScheme);
        try {
          for (const route of ["settings", ...routes] as const) {
            const pathname =
              route === "settings" ? "/settings" : route === "cron" ? "/cron" : pathForRoute(route);
            if (route === "appearance") {
              await page.evaluate(() => window.openclawControlUi!.navigate("settings"));
              await waitForControlUiRoute(page, { routeId: "settings" });
            }
            await page.evaluate(
              ({ route: routeId, pathname: targetPath }) => {
                window.openclawControlUi!.navigate(routeId, {
                  pathname: targetPath,
                  search: "",
                  hash: "",
                });
              },
              { route, pathname },
            );
            await waitForControlUiRoute(page, { routeId: route });
            await page.locator("html.openclaw-native-embed .shell--embed").waitFor();
            await page
              .locator(".native-embed-header openclaw-settings-save-indicator")
              .waitFor({ state: "attached" });
            await expectAbsent(page, [
              ".shell-nav, openclaw-app-topbar, .shell-chrome-controls, .settings-sidebar__footer, openclaw-macos-titlebar-controls, openclaw-keyboard-shortcuts-dialog",
              "resizable-divider:visible, .assistant-panel:visible, .debug-overlay:visible",
              "openclaw-assistant-panel-content, openclaw-debug-overlay-content",
            ]);
            if (route === "settings") {
              const list = page.locator(".settings-embed-list");
              await list.locator("a").first().waitFor();
              expect(
                await list
                  .locator("a")
                  .evaluateAll((links) =>
                    links.every((link) => link.getBoundingClientRect().height >= 44),
                  ),
              ).toBe(true);
            } else {
              await page.locator(".native-embed-header .page-title").waitFor();
              await page.locator("openclaw-router-outlet").waitFor();
            }
            if (route === "search") {
              await page.getByRole("combobox", { name: "Search provider", exact: true }).waitFor();
              await page.getByRole("button", { name: "Test search", exact: true }).waitFor();
              expect(await page.locator('openclaw-search-page [role="alert"]').count()).toBe(0);
            } else if (route === "devices") {
              await page.locator("details.device-entry > summary").first().click();
              await page
                .locator("details.device-entry[open] .device-entry__facts")
                .first()
                .waitFor();
            } else if (["secrets", "approvals", "debug"].includes(route)) {
              const content = page.locator(
                `openclaw-${route}-page :is(.secrets-store__list, .approval-log, .standing-grants, .command-lanes-table.settings-table--stacked)`,
              );
              for (const label of route === "secrets"
                ? ["SYNTHETIC_EXAMPLE_KEY", "SYNTHETIC_SERVICE_URL"]
                : route === "approvals"
                  ? ["echo synthetic-phone-layout-approval-command", "Healthy automation"]
                  : ["synthetic-long-background-lane-name"]) {
                await content.getByText(label, { exact: true }).waitFor();
              }
              if (viewport.width <= 400) {
                expect(
                  await content.evaluateAll((containers) =>
                    containers.every((container) => container.scrollWidth <= container.clientWidth),
                  ),
                  route,
                ).toBe(true);
              }
            } else if (route === "profile" && viewport.width <= 400) {
              const name = "Help for Saved accounts";
              const help = page.getByRole("button", { name, exact: true });
              await help.scrollIntoViewIfNeeded();
              const target = await help.boundingBox();
              assert(target, "help target has visible bounds");
              expect([target.width >= 44, target.height >= 44]).toEqual([true, true]);
              await page.mouse.click(target.x + target.width / 2, target.y + 4);
              await page.getByRole("dialog", { name, exact: true }).waitFor();
              await page.keyboard.press("Escape");
            } else if (route === "cron") {
              await page.getByText("Healthy automation", { exact: true }).first().waitFor();
            }
            expect(
              await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
              route,
            ).toBe(true);
            expect(
              await page
                .locator("main.content")
                .evaluate((main) => main.scrollWidth <= main.clientWidth),
              route,
            ).toBe(true);
          }
        } catch (error) {
          await captureControlUiE2eFailureDiagnostics(page, {
            error: error instanceof Error ? error : new Error(String(error)),
            label: "Control UI native embed settings E2E",
          });
          throw error;
        }
      }, 180_000);
    }
  }
});
