import type { Page } from "playwright";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { catalog, pluginModule, type NativePluginWindow } from "./native-plugin-ui.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Native plugin navigation" });

async function checkNavigation({ page }: { page: Page }, admin: boolean) {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const gateway = await installMockGateway(page, {
    operatorScopes: admin ? ["operator.admin"] : ["operator.read"],
    featureMethods: [
      ...defaultControlUiFeatureMethods,
      "plugins.controlUi.list",
      "plugins.controlUi.report",
      "plugins.controlUi.reload",
    ],
    methodResponses: {
      "plugins.list": { plugins: [], diagnostics: [], mutationAllowed: admin },
      "plugins.controlUi.list": catalog("one"),
      "plugins.controlUi.report": { ok: true },
      "plugins.controlUi.reload": catalog("workspace-default"),
    },
  });
  await page.route("**/__openclaw__/plugins/control-ui/ui-fixture/*/index.js", (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/javascript",
      body: pluginModule(new URL(route.request().url()).pathname.split("/").at(-2)!),
    }),
  );
  const heading = (name: string) => page.getByRole("heading", { name, exact: true });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const revisionOne = heading("Fixture revision one");
  const plugins = heading("Plugins");
  const customize = heading("Customize UI");
  await page.goto(`${suite.server.baseUrl}plugin?plugin=ui-fixture&id=proof`);
  await revisionOne.waitFor();
  await page.evaluate(() => (window as NativePluginWindow).nativePluginProof?.open?.("second"));
  await expect
    .poll(() => page.evaluate(() => (window as NativePluginWindow).nativePluginProof))
    .toMatchObject({ mounts: 1, view: "second" });
  const sidebar = page.locator("openclaw-app-sidebar");
  const pagesButton = sidebar
    .locator(".sidebar-rail")
    .getByRole("button", { name: "Pages", exact: true });
  await pagesButton.click();
  const pages = sidebar.locator(".sidebar-pages");
  const pluginLink = pages.getByRole("link", { name: "UI fixture", exact: true });
  await expect.poll(() => pluginLink.getAttribute("aria-current")).toBe("page");
  const builtInLink = pages.getByRole("link", { name: "Customize", exact: true });
  const openPages = async () => {
    if ((await pagesButton.getAttribute("aria-expanded")) !== "true") {
      await pagesButton.click();
    }
  };
  const selected = async (active: boolean, navigation: Promise<unknown>) => {
    await navigation;
    await (active ? revisionOne : plugins).waitFor();
    await openPages();
    await expect.poll(() => pluginLink.getAttribute("aria-current")).toBe(active ? "page" : null);
  };
  const measureWidth = (link: typeof pluginLink) =>
    link.evaluate((element) => element.getBoundingClientRect().width);
  await expect
    .poll(async () => {
      const [width, builtInWidth] = await Promise.all([
        measureWidth(pluginLink),
        measureWidth(builtInLink),
      ]);
      return Math.abs(width - builtInWidth);
    })
    .toBeLessThan(0.5);
  expect(await customize.count()).toBe(0);
  const choose = async (link: typeof pluginLink) => {
    await openPages();
    await link.click();
  };
  await selected(false, choose(builtInLink));
  await selected(true, choose(pluginLink));
  await selected(false, page.goBack());
  await selected(true, page.goForward());
  await page.goto(`${suite.server.baseUrl}plugin?p.filter=review&id=proof&plugin=ui-fixture`);
  await revisionOne.waitFor();
  await pagesButton.click();
  await expect.poll(() => pluginLink.getAttribute("aria-current")).toBe("page");
  await selected(false, choose(builtInLink));
  expect(await customize.count()).toBe(0);
  await page.goto(`${suite.server.baseUrl}settings/plugins?tab=advanced`);
  await plugins.waitFor();
  await gateway.waitForRequest("plugins.controlUi.report");
  expect(pageErrors).toEqual([]);
  await customize.waitFor();
  expect(await page.getByRole("dialog").count()).toBe(0);
  const workspace = page.getByRole("combobox", { name: "Workspace", exact: true });
  expect(await workspace.inputValue()).toBe("");
  if (!admin) {
    expect(await button("Reload plugin UI").count()).toBe(0);
    return;
  }
  if (process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR) {
    const dir = createControlUiE2eArtifactDir("customize");
    await page.screenshot({ path: `${dir}/workspace.png` });
  }
  await button("Keep on reload for Workspace").click();
  const reports = (await gateway.getRequests("plugins.controlUi.report")).length;
  await gateway.setMethodResponse("plugins.controlUi.list", catalog("workspace-default"));
  await button("Reload plugin UI").click();
  await gateway.waitForRequest("plugins.controlUi.reload");
  const activation = await gateway.waitForRequest("plugins.controlUi.report", { after: reports });
  expect(activation.params).toMatchObject({
    reports: [{ revision: "workspace-default", status: "activated" }],
  });
  expect(await workspace.inputValue()).toBe("");
  await button("Back to app").click();
  await choose(pluginLink);
  await heading("Fixture revision workspace-default").waitFor();
  expect(pageErrors).toEqual([]);
}

async function checkPhoneTitle({ page }: { page: Page }) {
  await installMockGateway(page, {
    featureMethods: [...defaultControlUiFeatureMethods, "plugins.controlUi.list"],
    methodResponses: {
      "plugins.list": { plugins: [], diagnostics: [], mutationAllowed: true },
      "plugins.controlUi.list": catalog("one"),
    },
  });
  await page.route("**/__openclaw__/plugins/control-ui/ui-fixture/*/index.js", (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/javascript",
      body: pluginModule("one", false),
    }),
  );
  await page.goto(`${suite.server.baseUrl}plugin?plugin=ui-fixture&id=proof`);
  await page.getByRole("heading", { name: "Fixture revision one", exact: true }).waitFor();
  await expect.poll(() => page.locator(".topbar-page-title").textContent()).toBe("UI fixture");
  await expect.poll(() => page.title()).toBe("UI fixture — OpenClaw");
}

suite.define(() => {
  it("applies a saved plugin page only on a fresh bare root", () =>
    suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        featureMethods: [
          ...defaultControlUiFeatureMethods,
          "plugins.controlUi.list",
          "plugins.controlUi.report",
          "fixture.preferences.get",
          "fixture.mountFailed",
        ],
        methodResponses: {
          "plugins.controlUi.list": catalog("saved"),
          "plugins.controlUi.report": { ok: true },
          "fixture.preferences.get": { page: "proof" },
          "fixture.mountFailed": { ok: true },
          "plugins.list": { plugins: [], diagnostics: [], mutationAllowed: true },
        },
      });
      await page.route("**/__openclaw__/plugins/control-ui/ui-fixture/*/index.js", (route) =>
        route.fulfill({
          status: 200,
          contentType: "text/javascript",
          body: `export default {
          id: "ui-fixture",
          async activate(host) {
            host.ui.registerPage({ id: "proof", label: "Saved", mount(container) {
              if (sessionStorage.getItem("fail-saved-page")) {
                void host.request("fixture.mountFailed");
                throw new Error("Saved page failed");
              }
              const title = document.createElement("h1");
              title.textContent = "Saved page";
              container.append(title);
            }});
            const { page } = await host.request("fixture.preferences.get");
            host.navigation.openPage({ id: page }, { replace: true });
          }
        };`,
        }),
      );
      const saved = page.getByRole("heading", { name: "Saved page" });
      await page.goto(`${suite.server.baseUrl}settings/plugins?tab=advanced`);
      await gateway.waitForRequest("plugins.controlUi.report");
      const plugins = page.getByRole("heading", { name: "Plugins", exact: true });
      await plugins.or(saved).first().waitFor();
      expect(await plugins.isVisible()).toBe(true);
      expect(page.url()).toBe(`${suite.server.baseUrl}settings/plugins?tab=advanced`);
      await page.goto(suite.server.baseUrl);
      await saved.waitFor();
      expect(page.url()).toBe(`${suite.server.baseUrl}plugin?plugin=ui-fixture&id=proof`);
      const composer = page.locator(".agent-chat__input");
      const connected = (await gateway.getRequests("connect")).length;
      const listed = (await gateway.getRequests("plugins.controlUi.list")).length;
      await gateway.closeLatest();
      await gateway.waitForRequest("connect", { after: connected });
      await gateway.waitForRequest("plugins.controlUi.list", { after: listed });
      expect(await saved.isVisible()).toBe(true);
      expect(page.url()).toBe(`${suite.server.baseUrl}plugin?plugin=ui-fixture&id=proof`);
      await page.evaluate(() => sessionStorage.setItem("fail-saved-page", "1"));
      await page.goto(suite.server.baseUrl);
      await gateway.waitForRequest("fixture.mountFailed");
      await composer.waitFor();
      expect(new URL(page.url()).pathname).toContain("/chat");
    }));

  it("keeps first-run setup visible when a plugin selects a workspace", () =>
    suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          agentModel: null,
          deferredMethods: ["openclaw.setup.detect"],
          operatorScopes: ["operator.admin"],
          featureMethods: [
            ...defaultControlUiFeatureMethods,
            "openclaw.setup.detect",
            "plugins.controlUi.list",
            "plugins.controlUi.report",
          ],
          methodResponses: {
            "plugins.controlUi.list": catalog("one"),
            "plugins.controlUi.report": { ok: true },
          },
        });
        await page.route("**/__openclaw__/plugins/control-ui/ui-fixture/*/index.js", (route) =>
          route.fulfill({
            status: 200,
            contentType: "text/javascript",
            body: `export default { id: "ui-fixture", activate(host) {
              host.ui.registerReplacement({
                id: "workspace", label: "Fixture workspace", surface: "workspace",
                mount(container) {
                  const title = document.createElement("h1");
                  title.textContent = "Fixture workspace";
                  container.append(title);
                }
              });
              host.ui.registerPage({ id: "proof", label: "Saved", mount() {} });
              host.navigation.openPage({ id: "proof" }, { replace: true });
              host.ui.selectReplacement("workspace", "workspace");
            }};`,
          }),
        );
        await page.goto(suite.server.baseUrl);
        await page.waitForURL("**/settings/model-providers?firstRun=1");
        const report = await gateway.waitForRequest("plugins.controlUi.report");
        expect(report.params).toMatchObject({ reports: [{ status: "activated" }] });
        const workspace = page.getByRole("heading", { name: "Fixture workspace", exact: true });
        const models = page.getByRole("heading", { name: "Models", exact: true });
        await workspace.or(models).first().waitFor();
        if (process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR) {
          const dir = createControlUiE2eArtifactDir("first-run");
          await page.screenshot({ path: `${dir}/setup.png` });
        }
        expect(await models.isVisible()).toBe(true);
        expect(await workspace.count()).toBe(0);
        await page.evaluate(() => {
          history.pushState(null, "", location.pathname);
          window.dispatchEvent(new PopStateEvent("popstate"));
        });
        await workspace.waitFor();
      },
    ));

  it("names a plugin page by its own label in the phone header and tab title", () =>
    suite.withPage({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" }, (fixture) =>
      checkPhoneTitle(fixture),
    ));
  it.each([true, false])(
    "updates native page selection and keeps reload in Plugins Advanced (admin: %s)",
    (admin) =>
      suite.withPage(
        { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
        (fixture) => checkNavigation(fixture, admin),
      ),
  );
});
