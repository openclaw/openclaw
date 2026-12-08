import { writeFile } from "node:fs/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiBundledSettingsStorageKey,
  installMockGateway,
  waitForControlUiRoute,
} from "../test-helpers/control-ui-e2e.ts";
import { observeLayoutShifts } from "../test-helpers/control-ui-layout-shift.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { observe } from "./desktop-panel.test-support.ts";
import { installScriptedRfbServer } from "./desktop-rfb-test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Systems workspace mocked Gateway E2E",
  startServerBeforeBrowser: true,
});

const systemInfo = {
  machineName: "Gateway machine",
  hostname: "gateway.test",
  platform: "linux",
  release: "test",
  arch: "x64",
  osLabel: "Linux",
  nodeVersion: "v26",
  pid: 1,
  uptimeMs: 1000,
  cpuCount: 4,
  loadAverage: [0.5, 0.4, 0.3],
  memoryTotalBytes: 8192,
  memoryFreeBytes: 4096,
};
const workerHistory = (state: "destroyed" | "failed", ageMs = 1_000) => ({
  state,
  profileId: "cloud",
  providerId: "crabbox",
  ...(state === "destroyed" ? { leaseId: "released-lease" } : {}),
  ageMs,
  attachedSessionIds: [],
  tunnelStatus: "stopped",
});

function installSystemsGateway(
  page: Page,
  additionalWorkers = 20,
  methodResponses: Record<string, unknown> = {},
) {
  return installMockGateway(page, {
    sessions: Array.from({ length: 30 }, (_, index) =>
      createControlUiSessionRow(`agent:main:task-${index}`, `Task ${index + 1}`, 30 - index),
    ),
    featureMethods: [
      "environments.list",
      "node.list",
      "system.info",
      "config.get",
      "config.patch",
      "desktop.observe",
      "sessions.create",
      "chat.metadata",
      "chat.startup",
    ],
    methodResponses: {
      "environments.list": {
        environments: [
          { id: "gateway", type: "local", label: "Gateway machine", status: "available" },
          { id: "worker-one", type: "worker", label: "Cloud worker", status: "available" },
          ...Array.from({ length: additionalWorkers }, (_, index) => ({
            id: `worker-${index + 2}`,
            type: "worker",
            label: `Worker ${index + 2}`,
            status: "available",
          })),
          ...(["destroyed", "failed"] as const).map((state) => ({
            id: `worker-${state}`,
            type: "worker",
            label: `${state} worker history`,
            status: state === "destroyed" ? "unavailable" : "error",
            worker: workerHistory(state),
          })),
        ],
      },
      "node.list": { nodes: [] },
      "system.info": systemInfo,
      ...methodResponses,
    },
  });
}

suite.define(() => {
  it.each([
    { id: "gateway", reorder: false },
    { id: "node:studio", reorder: false },
    { id: "node:studio", reorder: true },
  ])(
    "keeps keyboard focus on $id across a background device refresh (reorder: $reorder)",
    async ({ id, reorder }) => {
      await suite.withPage(
        { locale: "en-US", viewport: { width: 1280, height: 800 } },
        async ({ page }) => {
          const machines = (online: boolean) => ({
            environments: [
              { id: "gateway", type: "local", label: "Gateway machine", status: "available" },
              {
                id: "node:studio",
                type: "node",
                label: "Studio Mac",
                platform: "darwin",
                status: online ? "available" : "unavailable",
              },
              ...(reorder
                ? ["Workshop A", "Workshop B", "Workshop C"].map((label, index) => ({
                    id: "node:workshop-" + index,
                    type: "node",
                    label,
                    status: "available",
                  }))
                : []),
            ],
          });
          const gateway = await installSystemsGateway(page, 0, {
            "environments.list": machines(!reorder),
          });
          await page.goto(suite.server.baseUrl + "systems");
          const list = page.locator(".systems-sidebar");
          const node = list.getByRole("button", { name: /Studio Mac/ });
          const target =
            id === "gateway" ? list.getByRole("button", { name: /Gateway machine/ }) : node;
          await target.focus();
          await page.keyboard.press("Shift+Tab");
          await page.keyboard.press("Tab");
          expect(await target.evaluate((el) => el === document.activeElement)).toBe(true);
          const original = await target.evaluateHandle((el) => el);
          const order = () =>
            list.locator(".systems-group .systems-machine__name").allTextContents();
          if (reorder) {
            expect((await order()).at(-1)).toBe("Studio Mac");
          }
          await gateway.setMethodResponse("environments.list", machines(reorder));
          await gateway.emitGatewayEvent("node.runnerInventory.changed", {});
          await expect
            .poll(() => node.getAttribute("data-status"))
            .toBe(reorder ? "available" : "unavailable");
          if (reorder) {
            expect((await order())[0]).toBe("Studio Mac");
          }
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            await page.screenshot({
              path:
                suite.artifactDir +
                "/system-focus-" +
                (id === "gateway" ? "host" : "node") +
                ".png",
              animations: "disabled",
            });
          }
          expect(await original.evaluate((el) => el === document.activeElement)).toBe(true);
          await page.keyboard.press("Enter");
          await expect.poll(() => target.getAttribute("aria-pressed")).toBe("true");
        },
      );
    },
  );
  it.each([
    { width: 390, locale: "en", textScale: 100, actual: "Actual" },
    { width: 390, locale: "en", textScale: 140, actual: "Actual" },
    { width: 820, locale: "en", textScale: 100, actual: "Actual" },
    { width: 390, locale: "de", textScale: 100, actual: "Tatsächliche Größe" },
  ])(
    "keeps the complete desktop size label visible at $width px in $locale ($textScale%)",
    async ({ width, locale, textScale, actual }) => {
      await suite.withPage(
        { viewport: { width, height: 844 }, hasTouch: true },
        async ({ page }) => {
          const gateway = await installSystemsGateway(page, 0, {
            "environments.list": {
              environments: [
                {
                  id: "gateway",
                  type: "local",
                  label: "Gateway machine",
                  status: "available",
                  desktop: true,
                },
              ],
            },
            "desktop.observe": observe("sizing"),
          });
          await page.addInitScript(
            ({ key, locale: selectedLocale, textScale: selectedScale }) => {
              localStorage.setItem("openclaw.i18n.locale", selectedLocale);
              localStorage.setItem(key, JSON.stringify({ textScale: selectedScale }));
            },
            { key: controlUiBundledSettingsStorageKey(suite.server.baseUrl), locale, textScale },
          );
          await page.goto(suite.server.baseUrl + "new");
          await installScriptedRfbServer(page);
          await page.evaluate(() => window.openclawControlUi!.navigate("systems"));
          expect((await gateway.waitForRequest("desktop.observe")).params).toEqual({
            source: { kind: "host" },
            control: false,
          });
          const sizing = page.locator(".systems-desktop select.desktop-sizing");
          await sizing.waitFor();
          await page.evaluate(() => document.fonts.ready.then(() => {}));
          const fitWidth = await sizing.evaluate((select) => select.clientWidth);
          await sizing.selectOption("actual");
          const measurement = await sizing.evaluate((select: HTMLSelectElement) => {
            const style = getComputedStyle(select);
            const context = document.createElement("canvas").getContext("2d")!;
            context.font = style.font;
            const label = select.selectedOptions[0]!.label;
            return {
              label,
              width: select.clientWidth,
              remaining:
                select.getBoundingClientRect().width -
                Number.parseFloat(style.borderLeftWidth) -
                Number.parseFloat(style.borderRightWidth) -
                Number.parseFloat(style.paddingLeft) -
                Number.parseFloat(style.paddingRight) -
                context.measureText(label).width,
            };
          });
          expect(measurement.label).toBe(actual);
          expect(measurement.remaining, "the label fits before the chevron").toBeGreaterThanOrEqual(
            0,
          );
          expect(measurement.width, "changing size must not move neighboring actions").toBe(
            fitWidth,
          );
        },
      );
    },
  );

  it.each([390, 1280])(
    "keeps one useful Systems recovery message while reconnecting at %ipx",
    async (width) => {
      await suite.withPage(
        { viewport: { width, height: 900 }, locale: "en-US", serviceWorkers: "block" },
        async ({ page }) => {
          const gateway = await installSystemsGateway(page, 0, {
            "environments.list": {
              environments: [
                {
                  id: "gateway",
                  type: "local",
                  label: "Gateway machine",
                  status: "available",
                  desktop: false,
                },
              ],
            },
          });
          await page.goto(new URL("systems", suite.server.baseUrl).href);
          const workspace = page.locator(".systems-workspace");
          const desktop = workspace.locator(".systems-state");
          await desktop
            .getByRole("heading", { name: "No desktop available", exact: true })
            .waitFor();
          await gateway.setOnline(false);
          const recovery = "Reconnect to refresh devices or open a desktop.";
          await desktop.getByRole("heading", { name: recovery, exact: true }).waitFor();
          const repeatedMessages = await workspace
            .getByText(recovery, { exact: true })
            .filter({ visible: true })
            .count();
          const prematureRefreshHint = await desktop
            .getByText("Refresh devices to check screen-sharing availability on this computer.", {
              exact: true,
            })
            .count();
          const artifacts =
            process.env.OPENCLAW_CAPTURE_UI_PROOF === "1"
              ? createControlUiE2eArtifactDir("systems-recovery-" + width)
              : undefined;
          if (artifacts) {
            const frame = await takeControlUiScreenshotFrame(
              page,
              workspace,
              [desktop.getByRole("heading")],
              { animations: "disabled" },
            );
            await writeFile(artifacts + "/offline.png", frame.png);
          }
          await workspace.locator('.systems-toolbar button[aria-label="Device details"]').click();
          const details = workspace.locator(".systems-details");
          await details.locator("dd").getByText("Offline", { exact: true }).waitFor();
          const detailsRepeatedMessage = await details.getByText(recovery, { exact: true }).count();
          await gateway.setOnline(true);
          await desktop
            .getByRole("heading", { name: "No desktop available", exact: true })
            .waitFor();
          await details.getByRole("button", { name: "Close details", exact: true }).click();
          await details.waitFor({ state: "hidden" });
          expect(repeatedMessages, "One connection problem needs one recovery explanation").toBe(1);
          expect(
            prematureRefreshHint,
            "Refreshing devices cannot help while the Gateway is disconnected",
          ).toBe(0);
          expect(detailsRepeatedMessage, "Details already reports its disconnected status").toBe(0);
        },
      );
    },
  );
  it("keeps the phone gutter unchanged across cold, Activity and Chat entries", async () => {
    const proofDir = createControlUiE2eArtifactDir("systems-gutter");
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 390, height: 844 } },
      async ({ page }) => {
        await installSystemsGateway(page, 0);
        const header = page.locator(".systems-toolbar");
        const gutter = () =>
          header.evaluate((element) => {
            const { x, width } = element.getBoundingClientRect();
            return { x, width };
          });
        const capture = async (name: string) => {
          const frame = await takeControlUiScreenshotFrame(
            page,
            page.locator("body"),
            [header, page.locator(".systems-mobile-picker")],
            { animations: "disabled" },
          );
          await writeFile(`${proofDir}/${name}.png`, frame.png);
        };
        const navigate = async (path: "activity" | "systems") => {
          await page.getByRole("button", { name: "Expand sidebar", exact: true }).click();
          if (path === "activity") {
            // Activity heads the Users section; on a phone People only opens its list.
            await page.locator('[data-navigation-view="online"]').click();
            await page.locator(".sidebar-online__overview a").click();
            return;
          }
          await page.locator("[data-rail-more]").click();
          await page.locator(`.sidebar-pages-menu a[href$="/${path}"]`).click();
          await waitForControlUiRoute(page, { routeId: path });
          // Systems opens in the phone drawer; dismiss it to measure the page itself.
          await page.keyboard.press("Escape");
        };
        await page.goto(suite.server.baseUrl + "systems");
        await page
          .locator('.systems-mobile-picker option[value="worker-one"]')
          .waitFor({ state: "attached" });
        await capture("cold");
        const cold = await gutter();
        await navigate("activity");
        await waitForControlUiRoute(page, { routeId: "activity" });
        await navigate("systems");
        await header.waitFor();
        await capture("activity-return");
        expect(await gutter()).toEqual(cold);
        expect(cold).toEqual({ x: 8, width: 374 });
        await page.locator(".header-new-session").click();
        await page.locator(".new-session-page__message").waitFor();
        const inset = () =>
          page
            .locator("main.content")
            .evaluate((element) => getComputedStyle(element).paddingInline);
        expect(await inset()).toBe("0px");
        // New session shows the Sessions drawer, collapsed; Expand sidebar reopens it.
        await page.getByRole("button", { name: "Expand sidebar", exact: true }).click();
        await page.locator('.sidebar-recent-session[data-session-key="agent:main:task-0"]').click();
        await page.locator(".chat-thread").waitFor();
        expect(await inset()).toBe("0px");
        await navigate("systems");
        await header.waitFor();
        expect(await gutter()).toEqual(cold);
        await page.locator(".header-new-session").click();
        await page.locator(".new-session-page__message").waitFor();
        expect(await inset()).toBe("0px");
      },
    );
  });
  it.each([400, 820, 1280].flatMap((width) => [1, 12].map((diskCount) => ({ width, diskCount }))))(
    "keeps the overview steady at $width px with $diskCount disks",
    async ({ width, diskCount }) => {
      await suite.withPage(
        { locale: "en-US", serviceWorkers: "block", viewport: { width, height: 900 } },
        async ({ page }) => {
          const gateway = await installSystemsGateway(page, 0, {
            "system.info": {
              ...systemInfo,
              disks: Array.from({ length: diskCount }, (_, index) => ({
                path: `/volume-${index}`,
                totalBytes: 1024 ** 4,
                availableBytes: (diskCount - index) * 1024 ** 3,
              })),
            },
          });
          await page.goto(suite.server.baseUrl + "new");
          await waitForControlUiRoute(page, { routeId: "new-session" });
          // New session also lists environments for its place picker; hold only the Systems read.
          const inventoryRead = { includeDesktopSetup: true };
          const inventoryReads = await gateway.deferNext("environments.list", inventoryRead);
          await page.evaluate(() => {
            window.openclawControlUi!.navigate("systems");
          });
          await gateway.waitForRequest("environments.list", {
            match: inventoryRead,
            after: inventoryReads,
          });
          await waitForControlUiRoute(page, { routeId: "systems" });
          await page.locator(".systems-body").waitFor();
          const shifts = await observeLayoutShifts(page);
          if (width <= 640) {
            await page.getByRole("button", { name: "Show statistics" }).click();
          }
          await page.locator(".systems-overview .systems-vital.skeleton").first().waitFor();
          const body = page.locator(".systems-body");
          expect(await body.locator(".systems-state").isVisible()).toBe(false);
          const position = () => body.evaluate((element) => element.getBoundingClientRect().y);
          const initialY = await position();
          await expect
            .poll(() =>
              page.evaluate(() =>
                document
                  .getAnimations()
                  .every(
                    (animation) =>
                      !Number.isFinite(animation.effect?.getComputedTiming().endTime) ||
                      animation.playState === "finished",
                  ),
              ),
            )
            .toBe(true);
          await gateway.resolveDeferred("environments.list");
          await page.locator(".systems-volume-summary").waitFor();
          await expect.poll(position).toBe(initialY);
          expect(await body.locator(".systems-state").isVisible()).toBe(true);
          expect(await page.locator(".systems-volume-summary li:not([aria-hidden])").count()).toBe(
            Math.min(3, diskCount),
          );
          expect(
            await page
              .locator(".systems-overview")
              .evaluate((element) => element.scrollHeight <= element.clientHeight),
          ).toBe(true);
          await page.evaluate(
            () =>
              new Promise((resolve) => {
                requestAnimationFrame(() => requestAnimationFrame(resolve));
              }),
          );
          const layoutShifts = await shifts.evaluate((probe) => probe.read());
          expect(layoutShifts.value, JSON.stringify(layoutShifts, null, 2)).toBe(0);
          await shifts.evaluate((probe) => probe.stop());
          await shifts.dispose();
          const more = page.locator(".systems-volumes-link");
          await more.focus();
          await page.keyboard.press("Enter");
          await page.locator(".systems-details").waitFor();
          expect(await page.locator(".systems-details .systems-vital--disk").count()).toBe(
            diskCount,
          );
          expect(
            await page
              .locator(".systems-details")
              .evaluate((element) => element === document.activeElement),
          ).toBe(true);
          await page.getByRole("button", { name: "Close details" }).click();
          await expect
            .poll(() => more.evaluate((element) => element === document.activeElement))
            .toBe(true);

          // Selecting a worker may have no telemetry; the overview keeps its space.
          const picker = page.locator(".systems-mobile-picker");
          if (await picker.isVisible()) {
            await picker.selectOption("worker-one");
          } else {
            const worker = page
              .locator(".systems-sidebar")
              .getByRole("button", { name: /Cloud worker/ });
            if (!(await worker.isVisible())) {
              await page.getByRole("button", { name: "Expand sidebar", exact: true }).click();
            }
            await worker.click();
          }
          await expect
            .poll(() => page.locator(".systems-heading h1").textContent())
            .toBe("Cloud worker");
          expect(await position()).toBe(initialY);
        },
      );
    },
  );
  it("opens on the viewer at phone width until the operator chooses stats", async () => {
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 390, height: 844 } },
      async ({ page }) => {
        await installSystemsGateway(page, 0);
        await page.goto(suite.server.baseUrl + "systems");
        await page.locator(".systems-mobile-picker option[value='worker-one']").waitFor({
          state: "attached",
        });
        const overview = page.locator(".systems-overview");
        const stats = page.locator(".systems-overview__telemetry");
        const toolbarBottom = () =>
          page
            .locator(".systems-toolbar")
            .evaluate((element) => element.getBoundingClientRect().bottom);
        const bodyTop = () =>
          page.locator(".systems-body").evaluate((element) => element.getBoundingClientRect().top);

        expect(await overview.isVisible()).toBe(false);
        expect(await stats.count()).toBe(0);
        expect(await bodyTop()).toBe(await toolbarBottom());

        const show = page.getByRole("button", { name: "Show statistics" });
        await show.click();
        await stats.waitFor();
        expect(await bodyTop()).toBeGreaterThan(await toolbarBottom());

        // The choice survives leaving the page and overrides the width default.
        await page.evaluate(() => {
          window.openclawControlUi!.navigate("dashboards");
        });
        await expect.poll(() => page.locator("openclaw-systems-page").isVisible()).toBe(false);
        await page.evaluate(() => {
          window.openclawControlUi!.navigate("systems");
        });
        await stats.waitFor();

        await page.getByRole("button", { name: "Hide statistics" }).click();
        await expect.poll(() => stats.count()).toBe(0);
        await page.setViewportSize({ width: 1280, height: 900 });
        expect(await page.getByRole("button", { name: "Show statistics" }).isVisible()).toBe(true);
        expect(await overview.isVisible()).toBe(false);
      },
    );
  });

  it("follows the viewport until the operator chooses", async () => {
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const sampledAt = Date.UTC(2026, 0, 1);
        await page.clock.setFixedTime(sampledAt);
        const gateway = await installSystemsGateway(page, 0);
        await page.goto(suite.server.baseUrl + "systems");
        const stats = page.locator(".systems-overview__telemetry");
        await stats.waitFor();
        await page.setViewportSize({ width: 390, height: 844 });
        await expect.poll(() => stats.count()).toBe(0);
        const samples = (await gateway.getRequests("system.info")).length;
        // Expire the Date-based sample without advancing the separate polling timer.
        await page.clock.setFixedTime(sampledAt + 10_100);
        await page.setViewportSize({ width: 1280, height: 900 });
        await stats.waitFor();
        // Revealing stats must request a fresh sample before the 15-second polling tick.
        await expect
          .poll(async () => (await gateway.getRequests("system.info")).length, { timeout: 2_000 })
          .toBeGreaterThan(samples);
      },
    );
  });

  it("keeps search, filter and refresh reachable in the touch drawer", async () => {
    await suite.withPage(
      {
        locale: "en-US",
        serviceWorkers: "block",
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      },
      async ({ page }) => {
        const gateway = await installSystemsGateway(page, 0);
        await page.goto(suite.server.baseUrl + "systems");
        await gateway.waitForRequest("environments.list");
        await page.getByRole("button", { name: "Expand sidebar", exact: true }).tap();
        const inventory = page.locator(".systems-sidebar");
        await inventory.getByRole("searchbox", { name: "Find a device…" }).waitFor();
        await inventory.getByRole("button", { name: "Filter & sort devices" }).waitFor();
        const refresh = inventory.getByRole("button", { name: "Refresh devices" });
        await expect.poll(() => refresh.isEnabled()).toBe(true);
        expect(await refresh.evaluate((element) => getComputedStyle(element).opacity)).toBe("1");
        const reads = (await gateway.getRequests("environments.list")).length;
        await refresh.tap();
        await gateway.waitForRequest("environments.list", { after: reads });
      },
    );
  });

  it("names Macs consistently and enables a discovered desktop without reconnecting", async () => {
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1440, height: 900 } },
      async ({ page }) => {
        const originalConfig = {
          desktop: { host: { port: 5910, passwordFile: "/synthetic/vnc-password" } },
        };
        const gateway = await installSystemsGateway(page, 0, {
          "environments.list": {
            environments: [
              {
                id: "gateway",
                type: "local",
                label: "Gateway Mac",
                platform: "darwin",
                status: "available",
                desktopSetup: { state: "ready" },
              },
              {
                id: "node:mac",
                type: "node",
                label: "Paired Mac",
                platform: "macOS 27.0.0",
                status: "available",
              },
            ],
          },
          "system.info": {
            ...systemInfo,
            machineName: "Gateway Mac",
            platform: "darwin",
            release: "26.0.0",
            arch: "arm64",
            osLabel: "macOS 27.0.0",
            cpuCount: 8,
            memoryTotalBytes: 16 * 1024 ** 3,
            memoryFreeBytes: 8 * 1024 ** 3,
          },
          "config.get": {
            config: originalConfig,
            raw: JSON.stringify(originalConfig),
            hash: "desktop-config-0",
            valid: true,
            issues: [],
          },
        });
        await page.goto(suite.server.baseUrl + "systems");
        const inventory = page.locator(".systems-sidebar");
        await inventory.getByRole("button", { name: /Gateway Mac/ }).waitFor();

        await expect
          .poll(() => inventory.locator(".systems-machine__meta").allTextContents())
          .toEqual(["macOS 27.0.0", "macOS 27.0.0"]);
        expect(await page.locator(".systems-state").textContent()).toContain(
          "Screen Sharing is available",
        );
        expect((await gateway.getRequests("environments.list"))[0]?.params).toEqual({
          includeDesktopSetup: true,
        });
        expect(await gateway.getRequests("config.patch")).toHaveLength(0);
        expect(await gateway.getRequests("desktop.observe")).toHaveLength(0);
        await inventory.getByRole("searchbox", { name: "Find a device…" }).fill("macOS");
        await expect.poll(() => inventory.locator(".systems-machine").count()).toBe(2);
        await page
          .locator(".systems-toolbar")
          .getByRole("button", { name: "Device details" })
          .click();
        expect(await page.locator(".systems-details dd").allTextContents()).toContain(
          "macOS 27.0.0",
        );
        const systemReads = (await gateway.getRequests("system.info")).length;
        await gateway.deferNext("system.info");
        await inventory.getByRole("button", { name: "Refresh devices" }).click();
        await gateway.waitForRequest("system.info", { after: systemReads });
        await gateway.rejectDeferred("system.info", {
          code: "UNAVAILABLE",
          message: "Host information unavailable",
        });
        await expect
          .poll(() => inventory.locator(".systems-machine__meta").allTextContents())
          .toEqual(["macOS", "macOS 27.0.0"]);

        const enable = page.getByRole("button", { name: "Enable desktop access in OpenClaw" });
        const connectionCount = await gateway.getSocketCount();
        await gateway.deferNext("config.patch");
        await enable.click();
        const rejected = await gateway.waitForRequest("config.patch");
        if (!isRecord(rejected.params) || typeof rejected.params.raw !== "string") {
          throw new Error("Expected a serialized config patch");
        }
        expect(JSON.parse(rejected.params.raw)).toEqual({
          desktop: { host: { enabled: true } },
        });
        expect(rejected.params.baseHash).toBe("desktop-config-0");
        await gateway.rejectDeferred("config.patch", {
          code: "INVALID_REQUEST",
          message: "Desktop configuration could not be saved",
        });
        await page
          .getByRole("alert")
          .filter({ hasText: "Desktop configuration could not be saved" })
          .waitFor();
        expect(await gateway.getRequests("desktop.observe")).toHaveLength(0);

        await gateway.deferNext("config.patch");
        await enable.click();
        await gateway.waitForRequest("config.patch", { after: 1 });
        const enabledConfig = {
          desktop: { host: { ...originalConfig.desktop.host, enabled: true } },
        };
        await gateway.setMethodResponse("config.get", {
          config: enabledConfig,
          raw: JSON.stringify(enabledConfig),
          hash: "desktop-config-1",
          valid: true,
          issues: [],
        });
        await gateway.resolveDeferred("config.patch", {
          config: enabledConfig,
          hash: "desktop-config-1",
        });
        await page.getByRole("heading", { name: "Desktop access is enabled" }).waitFor();

        expect(await gateway.getRequests("config.patch")).toHaveLength(2);

        await gateway.setMethodResponse("desktop.observe", {
          __mockError: {
            code: "INVALID_REQUEST",
            message: "macOS account credentials are required to observe Screen Sharing",
            details: { code: "DESKTOP_CREDENTIALS_REQUIRED", auth: "ard-account" },
          },
        });
        await gateway.setMethodResponse("environments.list", {
          environments: [
            {
              id: "gateway",
              type: "local",
              label: "Gateway Mac",
              platform: "darwin",
              status: "available",
              desktop: true,
            },
          ],
        });
        await gateway.emitGatewayEvent("config.changed", { hash: "desktop-config-1" });
        const observed = await gateway.waitForRequest("desktop.observe");
        expect(observed.params).toEqual({ source: { kind: "host" }, control: false });
        await page.getByLabel("macOS username").waitFor();
        expect(await gateway.getSocketCount()).toBe(connectionCount);
      },
    );
  });

  it.each(["needs-server", "unsupported", "managed"] as const)(
    "shows the next step for %s without enabling access",
    async (state) => {
      await suite.withPage(
        { locale: "en-US", serviceWorkers: "block", viewport: { width: 1440, height: 900 } },
        async ({ page }) => {
          const gateway = await installSystemsGateway(page, 0, {
            "environments.list": {
              environments: [
                {
                  id: "gateway",
                  type: "local",
                  label: "Gateway machine",
                  platform: "linux",
                  status: "available",
                  desktopSetup: { state },
                },
              ],
            },
          });
          await page.goto(suite.server.baseUrl + "systems");
          const next = page.getByRole("button", {
            name: state === "managed" ? "Enable desktop access in OpenClaw" : "Check again",
          });
          await next.waitFor();
          expect(await gateway.getRequests("config.patch")).toHaveLength(0);
          expect(await gateway.getRequests("desktop.observe")).toHaveLength(0);
          if (state !== "managed") {
            const reads = (await gateway.getRequests("environments.list")).length;
            await next.click();
            await gateway.waitForRequest("environments.list", { after: reads });
          }
        },
      );
    },
  );

  it("restores Device details to each Systems history entry without moving keyboard focus", async () => {
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1440, height: 900 } },
      async ({ page }) => {
        await installMockGateway(page, {
          sessions: [],
          featureMethods: ["environments.list", "node.list", "system.info"],
          methodResponses: {
            "environments.list": {
              environments: [
                { id: "gateway", type: "local", label: "Gateway machine", status: "available" },
                {
                  id: "node:storage",
                  type: "node",
                  label: "Storage device",
                  platform: "linux",
                  status: "available",
                },
              ],
            },
            "node.list": {
              nodes: [
                {
                  nodeId: "storage",
                  displayName: "Storage device",
                  platform: "linux",
                  connected: true,
                  paired: true,
                  caps: [],
                  commands: [],
                  hostStats: {
                    ...systemInfo,
                    updatedAtMs: Date.now(),
                    disks: Array.from({ length: 15 }, (_, index) => ({
                      path: "/mnt/volume-" + (index + 1),
                      totalBytes: 1024 ** 4,
                      availableBytes: (50 + index) * 1024 ** 3,
                    })),
                  },
                },
              ],
            },
            "system.info": systemInfo,
          },
        });

        const openPage = async (name: string, path: string) => {
          const rail = page.locator(".sidebar-rail");
          const pinned = rail.locator(`a[href="/${path}"]:visible`).first();
          if (await pinned.count()) {
            await pinned.click();
          } else {
            await rail.getByRole("button", { name: "Pages", exact: true }).click();
            await page
              .getByRole("link", { name, exact: true })
              .filter({ visible: true })
              .last()
              .click();
          }
          await page.waitForURL(suite.server.baseUrl + path);
        };
        const details = page.locator(".systems-details");
        const waitForUsage = async () => {
          await page.waitForURL(suite.server.baseUrl + "usage");
          await page.locator("openclaw-usage-page").waitFor();
          await details.waitFor({ state: "hidden" });
        };
        const close = details.getByRole("button", { name: "Close details", exact: true });
        const volumes = details.locator(".systems-vital--disk");
        const top = () => details.evaluate((element) => element.scrollTop);
        const anchor = () =>
          details.evaluate((element) => {
            const box = element.getBoundingClientRect();
            const row = [...element.querySelectorAll(".systems-vital--disk")].find((volume) => {
              const bounds = volume.getBoundingClientRect();
              return bounds.bottom > box.top && bounds.top < box.bottom;
            });
            return (
              row && { label: row.textContent, offset: row.getBoundingClientRect().top - box.top }
            );
          });
        const scroll = async (delta: number) => {
          await details.hover({ position: { x: 120, y: 295 } });
          await page.mouse.wheel(0, delta);
          await expect.poll(top).toBe(delta);
          const visible = await anchor();
          expect(visible).toBeDefined();
          return { offset: delta, visible };
        };
        const expectPosition = async (position: Awaited<ReturnType<typeof scroll>>) => {
          await expect.poll(() => volumes.count()).toBe(15);
          await expect.poll(top).toBe(position.offset);
          expect(await anchor()).toEqual(position.visible);
          await expect
            .poll(() => details.evaluate((element) => element === document.activeElement))
            .toBe(true);
        };

        await page.goto(suite.server.baseUrl + "systems");
        await page
          .locator(".systems-sidebar")
          .getByRole("button", { name: /Storage device/ })
          .click();
        const open = page
          .locator(".systems-toolbar")
          .getByRole("button", { name: "Device details" });
        await open.click();
        await expect.poll(() => volumes.count()).toBe(15);
        const older = await scroll(604);
        await openPage("Usage", "usage");
        await waitForUsage();
        await page.goBack();
        await expectPosition(older);

        await page.goForward();
        await waitForUsage();
        await openPage("Systems", "systems");
        await expect.poll(top).toBe(0);
        const newer = await scroll(520);
        await page.goBack();
        await waitForUsage();
        await page.goForward();
        await expectPosition(newer);
        await page.keyboard.press("Tab");
        await expect
          .poll(() => close.evaluate((element) => element === document.activeElement))
          .toBe(true);
      },
    );
  });

  it("scrolls the systems middle sidebar without moving the personal rail", async () => {
    await suite.withPage(
      {
        locale: "en-US",
        serviceWorkers: "block",
        viewport: { width: 1440, height: 900 },
      },
      async ({ page }) => {
        // The middle column no longer includes the navigation stack: overflow its own roster.
        await installSystemsGateway(page, 40);
        await page.goto(suite.server.baseUrl + "systems");
        const home = page.locator(".sidebar-rail__bottom .sidebar-footer-bar__home");
        const scroller = page.locator(".sidebar-shell__body");
        const railControls = page.locator(
          ".sidebar-rail__bottom :is(.sidebar-footer-bar__home, .sidebar-issues-button, .sidebar-identity-card)",
        );
        const railBounds = () =>
          railControls.evaluateAll((controls) =>
            controls.map((control) => {
              const { x, y, width, height } = control.getBoundingClientRect();
              return { x, y, width, height };
            }),
          );
        const row = page.locator(".systems-machine").first();
        await row.waitFor();
        const homeTop = () => home.evaluate((element) => element.getBoundingClientRect().top);
        const rowTop = () => row.evaluate((element) => element.getBoundingClientRect().top);
        await home.hover();
        await row.hover();
        const initialHomeTop = await homeTop();
        const initialRowTop = await rowTop();
        const firstRow = await row.elementHandle();
        const initialRailBounds = await railBounds();
        expect(initialRailBounds).toHaveLength(3);

        await page.mouse.wheel(0, 160);
        await expect
          .poll(() =>
            firstRow!.evaluate(
              (element, top) =>
                !element.isConnected || element.getBoundingClientRect().top < top - 80,
              initialRowTop,
            ),
          )
          .toBe(true);

        expect(await homeTop()).toBe(initialHomeTop);
        expect(await railBounds()).toEqual(initialRailBounds);
        expect(await scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(80);

        await page.mouse.wheel(0, -1000);
        await expect.poll(rowTop).toBeCloseTo(initialRowTop, 0);
        await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(0);
        await home.hover();
        await page.mouse.wheel(0, 120);
        expect(await homeTop()).toBe(initialHomeTop);
        expect(await railBounds()).toEqual(initialRailBounds);
        expect(await scroller.evaluate((element) => element.scrollTop)).toBe(0);
        expect(await rowTop()).toBeCloseTo(initialRowTop, 0);
        await firstRow!.dispose();
      },
    );
  });

  it("loads the lazy workspace and keeps its machine picker aligned after navigation", async () => {
    const context = await suite.browser.newContext({
      locale: "en-US",
      serviceWorkers: "block",
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();
    const gateway = await installSystemsGateway(page, 0);
    try {
      await page.goto(suite.server.baseUrl + "systems");
      await gateway.waitForRequest("environments.list");
      const inventory = page.locator(".systems-sidebar");
      await inventory.getByRole("button", { name: /Cloud worker/ }).click();
      await expect
        .poll(() => page.locator(".systems-heading h1").textContent())
        .toBe("Cloud worker");

      expect(await inventory.getByRole("button", { name: /worker history/ }).count()).toBe(0);
      expect(await inventory.locator(".systems-group .systems-machine").count()).toBe(1);
      // Leave through a page without a sidebar so the Sessions view and its inventory remain.
      await evaluateControlUiContext(page, (app) => app.navigate("usage"));
      await expect.poll(() => page.locator(".systems-sidebar").count()).toBe(0);
      await evaluateControlUiContext(page, (app) => app.navigate("systems"));
      await inventory.waitFor();
      await expect
        .poll(() => page.locator(".systems-heading h1").textContent())
        .toBe("Cloud worker");
      await page.setViewportSize({ width: 640, height: 900 });
      const picker = page.locator(".systems-mobile-picker");
      await expect.poll(() => picker.isVisible()).toBe(true);
      expect(await picker.inputValue()).toBe("worker-one");
      expect(await picker.locator("option").allTextContents()).not.toEqual(
        expect.arrayContaining([expect.stringContaining("worker history")]),
      );
      expect(await page.locator("openclaw-systems-page").count()).toBe(1);
      await gateway.setMethodResponse("environments.list", {
        environments: [
          { id: "gateway", type: "local", label: "Gateway machine", status: "available" },
          {
            id: "worker-one",
            type: "worker",
            label: "Cloud worker",
            status: "unavailable",
            worker: workerHistory("destroyed", 2_000),
          },
        ],
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await inventory.getByRole("button", { name: "Refresh devices" }).click();
      await expect.poll(() => inventory.locator(".systems-machine").count()).toBe(1);
      expect(await inventory.locator(".systems-group").count()).toBe(0);
      await page.setViewportSize({ width: 640, height: 900 });
      expect(await picker.locator('option[value="worker-one"]').count()).toBe(0);
    } finally {
      await context.close();
    }
  });
  it("reports the source and geometry of a layout shift", async () => {
    await suite.withPage({}, async ({ page }) => {
      await page.setContent(
        '<div id="moving" style="position:absolute;left:8px;top:8px;width:100px;height:40px">Probe</div>',
      );
      const paint = () =>
        page.evaluate(
          () =>
            new Promise((resolve) => {
              requestAnimationFrame(() => requestAnimationFrame(resolve));
            }),
        );
      await paint();
      const shifts = await observeLayoutShifts(page);
      await page.locator("#moving").evaluate((element) => {
        element.style.top = "28px";
      });
      await paint();
      const result = await shifts.evaluate((probe) => probe.read());
      expect(result.entries[0]?.value).toBeGreaterThan(0);
      expect(result.entries).toContainEqual({
        startTime: expect.any(Number),
        value: expect.any(Number),
        hadRecentInput: expect.any(Boolean),
        sources: [
          {
            node: "div#moving",
            previousRect: { x: 8, y: 8, width: 100, height: 40 },
            currentRect: { x: 8, y: 28, width: 100, height: 40 },
          },
        ],
      });
      await shifts.evaluate((probe) => probe.stop());
      await shifts.dispose();
    });
  });
});
