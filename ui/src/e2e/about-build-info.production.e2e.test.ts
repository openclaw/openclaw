import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, inject, it } from "vitest";
import { createOpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { normalizeControlUiBuildInfo } from "../build-info-normalizers.ts";
import {
  waitForControlUiGatewayReady,
  waitForControlUiGatewayReconnecting,
} from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { buildProductionControlUiE2e } from "../test-helpers/control-ui-e2e.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

let uiRoot: string;
const suite = createControlUiE2eSuite({
  name: "About build identity in the production Control UI",
  startServerBeforeBrowser: true,
  async startServer() {
    const prebuilt = inject("controlUiE2ePrebuiltAssets");
    const gateway = await createOpenClawTestInstance({
      name: "about-build-identity",
      ...(prebuilt ? { entrypoint: ["dist/index.js"] } : {}),
      env: { OPENCLAW_NO_RESPAWN: "1" },
    });
    const baseUrl = `http://127.0.0.1:${gateway.port}/`;
    try {
      await gateway.entrypoint();
      uiRoot = prebuilt?.root ?? path.resolve("dist/control-ui");
      if (
        !(await access(path.join(uiRoot, "index.html")).then(
          () => true,
          () => false,
        ))
      ) {
        const { buildId } = normalizeControlUiBuildInfo(
          JSON.parse(await readFile("dist/build-info.json", "utf8")),
        );
        uiRoot = gateway.state.path("built-ui");
        await buildProductionControlUiE2e(uiRoot, buildId);
      }
      await gateway.state.writeConfig({
        gateway: {
          mode: "local",
          bind: "loopback",
          port: gateway.port,
          auth: { mode: "none" },
          controlUi: { enabled: true, root: uiRoot },
        },
        agents: { defaults: { heartbeat: { every: "0m" } } },
        browser: { enabled: false },
        cron: { enabled: false },
        discovery: { mdns: { mode: "off" }, wideArea: { enabled: false } },
        models: { catalogRefresh: { enabled: false } },
        plugins: { enabled: false },
        update: { checkOnStart: false },
      });
      await gateway.startGateway();
      return { baseUrl, close: () => gateway.cleanup() };
    } catch (error) {
      return await runQaGatewayFixture(
        async (): Promise<never> => {
          throw error;
        },
        () => gateway.cleanup(),
      );
    }
  },
});

suite.define(() => {
  it("copies full build identity and retains the Gateway version without claiming a live socket", async () => {
    await suite.withPage(
      {
        ...createControlUiE2eContextOptions(),
        colorScheme: "light",
        timezoneId: "UTC",
        permissions: ["clipboard-read", "clipboard-write"],
      },
      async ({ page }) => {
        const { baseUrl } = suite.server;
        const origin = new URL(baseUrl).origin;
        await page.route("**/*", (route) =>
          new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
        );
        let dropConnection: (() => Promise<void>) | undefined;
        let offline = false;
        await page.routeWebSocket("**/*", (socket) => {
          if (offline || new URL(socket.url()).origin !== origin.replace("http:", "ws:")) {
            void socket.close({ code: 1013, reason: "Temporary socket interruption" });
            return;
          }
          const server = socket.connectToServer();
          socket.onMessage((message) => {
            // The shell can fetch passive update status. It is not part of this proof.
            if (JSON.parse(message.toString()).method !== "update.status") {
              server.send(message);
            }
          });
          dropConnection = () =>
            socket.close({ code: 1013, reason: "Temporary socket interruption" });
        });

        await page.goto(new URL("/settings/about", baseUrl).href);
        await waitForControlUiGatewayReady(page);
        const entry = await page.locator('script[type="module"][src]').first().getAttribute("src");
        expect(entry).toMatch(/^\/assets\/index-.+\.js$/u);
        const served = await page.request.get(new URL(entry!, baseUrl).href);
        expect(served.ok()).toBe(true);
        expect(
          (await served.body()).equals(await readFile(path.join(uiRoot, entry!.slice(1)))),
        ).toBe(true);

        const about = page.locator("openclaw-about-page");
        const version = about.locator('dl[aria-label="Gateway"] dd').first();
        const fullCommit = await about
          .locator('dl[aria-label="Web app build details"] dt', { hasText: /^Commit$/u })
          .locator("xpath=following-sibling::dd[1]/code")
          .getAttribute("title");
        expect(fullCommit).toMatch(/^[0-9a-f]{40}$/u);
        const liveVersion = (await version.textContent())?.trim();
        expect(liveVersion).toMatch(/^\d+\.\d+\.\d+/u);
        const footer = page.locator(".settings-sidebar__footer");
        const buildLink = footer.getByRole("link", { name: "Web app build details", exact: true });
        const hoverCard = footer.locator(".sidebar-build-hover-card");
        const gatewayValue = hoverCard.locator("dd").last();
        const reconnecting = footer.getByText("Reconnecting", { exact: true });
        const capture = async (name: string, tooltip = false) => {
          if (process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR) {
            const frame = await takeControlUiScreenshotFrame(
              page,
              page.locator("body"),
              tooltip ? [version, hoverCard] : [version],
              { animations: "disabled" },
            );
            await writeFile(path.join(suite.artifactDir, name + ".png"), frame.png);
          }
        };

        await capture("initial");
        await buildLink.hover();
        await hoverCard.waitFor();
        await hoverCard.getByRole("button", { name: "Copy full commit hash", exact: true }).click();
        await hoverCard.getByRole("button", { name: "Commit hash copied", exact: true }).waitFor();
        expect.soft(await page.evaluate(() => navigator.clipboard.readText())).toBe(fullCommit);
        await about.getByRole("heading", { name: "About", exact: true }).click();

        offline = true;
        await dropConnection!();
        await waitForControlUiGatewayReconnecting(page);
        await reconnecting.waitFor();
        await expect.poll(async () => (await version.textContent())?.trim()).toBe(liveVersion);
        await capture("reconnecting");
        await buildLink.hover();
        await hoverCard.waitFor();
        await capture("reconnecting-build-card", true);
        expect.soft((await gatewayValue.textContent())?.trim()).toBe(liveVersion);
        expect
          .soft(await gatewayValue.locator(".sidebar-build-hover-card__gateway-state").count())
          .toBe(0);

        await about.getByRole("heading", { name: "About", exact: true }).click();
        offline = false;
        await waitForControlUiGatewayReady(page);
        await reconnecting.waitFor({ state: "hidden" });
        await expect.poll(async () => (await version.textContent())?.trim()).toBe(liveVersion);
        expect(page.url()).toBe(new URL("/settings/about", baseUrl).href);
        await capture("recovered");
        await buildLink.hover();
        await hoverCard.waitFor();
        await capture("recovered-build-card", true);
      },
    );
  });
});
