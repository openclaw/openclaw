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

const systemsTitle = (page: Page) => page.locator("openclaw-systems-page h1.page-title");
const screenAction = (page: Page, name: "View screen" | "Hide screen") =>
  page.locator("openclaw-systems-page .systems-actions").getByRole("button", { name, exact: true });

/** Opens an online machine's page from its overview card. */
async function openMachineCard(page: Page, name: string) {
  await page.locator("openclaw-systems-page button.systems-card").filter({ hasText: name }).click();
  await expect.poll(() => systemsTitle(page).textContent()).toBe(name);
}

/** Opens any inventory row from the sidebar, expanding the drawer when it is collapsed. */
async function openFromSidebar(page: Page, name: RegExp) {
  const row = page.locator(".systems-sidebar").getByRole("button", { name });
  if (!(await row.isVisible())) {
    await page.getByRole("button", { name: "Expand sidebar", exact: true }).click();
  }
  await row.click();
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
        { locale: "en-US", viewport: { width: 1280, height: 900 } },
        async ({ page }) => {
          // Neighbours sort ahead of Studio Mac; taking them offline moves them into the collapsed
          // Offline group, so the focused row changes position without leaving its own group.
          const neighbours = reorder ? ["Annex A", "Annex B", "Annex C"] : ["Annex A"];
          const machines = (neighboursOnline: boolean) => ({
            environments: [
              { id: "gateway", type: "local", label: "Gateway machine", status: "available" },
              {
                id: "node:studio",
                type: "node",
                label: "Studio Mac",
                platform: "darwin",
                status: "available",
              },
              ...neighbours.map((label, index) => ({
                id: "node:annex-" + index,
                type: "node",
                label,
                status: neighboursOnline ? "available" : "unavailable",
              })),
            ],
          });
          const gateway = await installSystemsGateway(page, 0, {
            "environments.list": machines(true),
          });
          await page.goto(suite.server.baseUrl + "systems");
          const list = page.locator(".systems-sidebar");
          const node = list.getByRole("button", { name: /Studio Mac/ });
          const neighbour = list.getByRole("button", { name: /Annex A/ });
          const target =
            id === "gateway" ? list.getByRole("button", { name: /Gateway machine/ }) : node;
          await target.focus();
          await page.keyboard.press("Shift+Tab");
          await page.keyboard.press("Tab");
          expect(await target.evaluate((el) => el === document.activeElement)).toBe(true);
          const original = await target.evaluateHandle((el) => el);
          const order = () =>
            list.locator('[data-group="machines"] .systems-machine__name').allTextContents();
          expect(await order()).toEqual(["Gateway machine", ...neighbours, "Studio Mac"]);
          await gateway.setMethodResponse("environments.list", machines(false));
          await gateway.emitGatewayEvent("node.runnerInventory.changed", {});
          await expect.poll(order).toEqual(["Gateway machine", "Studio Mac"]);
          expect(await neighbour.count()).toBe(0);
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
          await expect
            .poll(() => systemsTitle(page).textContent())
            .toBe(id === "gateway" ? "Gateway machine" : "Studio Mac");
        },
      );
    },
  );
  it("keeps the end of similar device names visible and recovers focus from a removed device", async () => {
    await suite.withPage(
      { viewport: { width: 390, height: 844 }, hasTouch: true },
      async ({ page }) => {
        const prefix = "Observatory calibration workstation for the overnight support team ";
        const device = (id: string, label: string) => ({
          id: "node:observatory-calibration-workstation-overnight-support-" + id,
          type: "node",
          label,
          status: "available",
        });
        const north = device("north", prefix + "north");
        const south = device("south", prefix + "south");
        const twins = [device("twin-a", "Twin"), device("twin-b", "Twin")];
        const gateway = await installSystemsGateway(page, 0, {
          "environments.list": { environments: [north, south, ...twins] },
        });
        const layout = (selector: string) =>
          page.locator(selector).evaluateAll((names) =>
            names.map((name) => {
              const [head, tail] = name.children;
              const start = head!.getBoundingClientRect();
              const end = tail!.getBoundingClientRect();
              const row = name.closest("button")!.getBoundingClientRect();
              return {
                title: name.getAttribute("title"),
                clipped: head!.scrollWidth > Math.ceil(start.width),
                oneLine: start.top === end.top && start.height === end.height,
                endVisible: end.right <= row.right,
              };
            }),
          );
        const long = (title: string) => ({
          title,
          clipped: true,
          oneLine: true,
          endVisible: true,
        });
        const longTexts = [north.label, south.label, twins[0]!.id, twins[1]!.id].map(long);
        await page.goto(suite.server.baseUrl + "systems");
        await page.locator(".systems-card").first().waitFor();
        expect(
          await layout('.systems-card [title^="Observatory"], .systems-card [title^="node:"]'),
        ).toEqual(longTexts);

        await page.getByRole("button", { name: "Expand sidebar", exact: true }).tap();
        const inventory = page.locator(".systems-sidebar");
        await inventory.getByRole("button", { name: south.label }).waitFor();
        expect(
          await layout(
            '.systems-sidebar [title^="Observatory"], .systems-sidebar [title^="node:"]',
          ),
        ).toEqual(longTexts);

        const removed = inventory.getByRole("button", { name: south.label });
        await removed.focus();
        await gateway.setMethodResponse("environments.list", { environments: [north, ...twins] });
        await gateway.emitGatewayEvent("node.runnerInventory.changed", {});
        await removed.waitFor({ state: "detached" });
        const neighbor = inventory.getByRole("button", { name: twins[0]!.id });
        await expect
          .poll(() => neighbor.evaluate((el) => el === document.activeElement))
          .toBe(true);
        await page.keyboard.press("Enter");
        await expect.poll(() => systemsTitle(page).textContent()).toBe("Twin");
      },
    );
  });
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
          const card = page
            .locator("openclaw-systems-page button.systems-card")
            .filter({ hasText: "Gateway machine" });
          await card.click();
          await expect.poll(() => systemsTitle(page).textContent()).toBe("Gateway machine");
          expect(await gateway.getRequests("desktop.observe")).toHaveLength(0);
          // The screen action is localized; it is the only button beside the range control.
          await page.locator("openclaw-systems-page .systems-actions > button").click();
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
          const systems = page.locator("openclaw-systems-page");
          const workspace = systems.locator(".systems-workspace");
          const subtitle = systems.locator(".hub-page-header .page-subtitle");
          await openMachineCard(page, "Gateway machine");
          const screen = workspace.locator(".systems-screen");
          const refreshHint =
            "Refresh devices to check screen-sharing availability on this computer.";
          await screen.getByText(refreshHint, { exact: true }).waitFor();
          await gateway.setOnline(false);
          const recovery = "Devices can refresh once the Gateway reconnects.";
          await subtitle.getByText(recovery, { exact: true }).waitFor();
          const repeatedMessages = await systems
            .getByText(recovery, { exact: true })
            .filter({ visible: true })
            .count();
          const prematureRefreshHint = await workspace
            .getByText(refreshHint, { exact: true })
            .count();
          const railRepeatedMessage = await workspace
            .locator(".systems-rail")
            .getByText(recovery, { exact: true })
            .count();
          const artifacts =
            process.env.OPENCLAW_CAPTURE_UI_PROOF === "1"
              ? createControlUiE2eArtifactDir("systems-recovery-" + width)
              : undefined;
          if (artifacts) {
            const frame = await takeControlUiScreenshotFrame(page, systems, [subtitle, screen], {
              animations: "disabled",
            });
            await writeFile(artifacts + "/offline.png", frame.png);
          }
          expect(await systemsTitle(page).textContent()).toBe("Gateway machine");
          await gateway.setOnline(true);
          await expect.poll(() => subtitle.textContent()).toContain("Online");
          await screen.getByText(refreshHint, { exact: true }).waitFor();
          expect(await systemsTitle(page).textContent()).toBe("Gateway machine");
          expect(repeatedMessages, "One connection problem needs one recovery explanation").toBe(1);
          expect(
            prematureRefreshHint,
            "Refreshing devices cannot help while the Gateway is disconnected",
          ).toBe(0);
          expect(railRepeatedMessage, "The header already reports the disconnected Gateway").toBe(
            0,
          );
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
        const header = page.locator("openclaw-systems-page .hub-page-header");
        const workspace = page.locator("openclaw-systems-page .systems-workspace");
        const contentBox = (element: Element) => {
          const style = getComputedStyle(element);
          const { left, right } = element.getBoundingClientRect();
          return {
            start: left + Number.parseFloat(style.paddingLeft),
            end: right - Number.parseFloat(style.paddingRight),
          };
        };
        const gutter = async () => ({
          header: await header.evaluate(contentBox),
          workspace: await workspace.evaluate(contentBox),
        });
        const capture = async (name: string) => {
          const frame = await takeControlUiScreenshotFrame(
            page,
            page.locator("body"),
            [header, page.locator("openclaw-systems-page .systems-band")],
            { animations: "disabled" },
          );
          await writeFile(`${proofDir}/${name}.png`, frame.png);
        };
        const navigate = async (path: "activity" | "systems") => {
          await page.getByRole("button", { name: "Expand sidebar", exact: true }).click();
          if (path === "activity") {
            await page.locator('[data-navigation-view="online"]').click();
            await page.locator(".sidebar-online__overview a").click();
            return;
          }
          await page.locator("[data-rail-more]").click();
          await page.locator(`.sidebar-pages-menu a[href$="/${path}"]`).click();
          await waitForControlUiRoute(page, { routeId: path });
          await page.keyboard.press("Escape");
        };
        await page.goto(suite.server.baseUrl + "systems");
        await page.locator("openclaw-systems-page button.systems-card").first().waitFor();
        await capture("cold");
        const cold = await gutter();
        expect(cold.header.start, "the title shares the overview gutter").toBe(
          cold.workspace.start,
        );
        await navigate("activity");
        await waitForControlUiRoute(page, { routeId: "activity" });
        await navigate("systems");
        await header.waitFor();
        await capture("activity-return");
        expect(await gutter()).toEqual(cold);
        await page.locator(".header-new-session").click();
        await page.locator(".new-session-page__message").waitFor();
        const inset = () =>
          page
            .locator("main.content")
            .evaluate((element) => getComputedStyle(element).paddingInline);
        expect(await inset()).toBe("0px");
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
    "keeps the fleet overview steady at $width px with $diskCount disks",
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
          const workspace = page.locator("openclaw-systems-page .systems-workspace");
          const skeleton = workspace.locator('.systems-fleet[aria-busy="true"]');
          await skeleton.waitFor();
          const shifts = await observeLayoutShifts(page);
          expect(await systemsTitle(page).textContent()).toBe("Command center");
          const position = () => workspace.evaluate((element) => element.getBoundingClientRect().y);
          const fleetTop = () =>
            workspace
              .locator(".systems-fleet")
              .evaluate((element) => element.getBoundingClientRect().y);
          const initialY = await position();
          const skeletonTop = await fleetTop();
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
          await workspace.locator("button.systems-card").first().waitFor();
          expect(await skeleton.count()).toBe(0);
          await expect.poll(position).toBe(initialY);
          expect(await fleetTop(), "the fleet replaces its skeleton in place").toBe(skeletonTop);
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

          await openMachineCard(page, "Gateway machine");
          const diskChips = workspace.locator(".systems-chips li").filter({ hasText: / disk$/ });
          // Several volumes are summed into one disk fact on the machine page.
          if (diskCount > 1) {
            await expect.poll(() => diskChips.count()).toBe(1);
          }
          expect(await position()).toBe(initialY);

          await openFromSidebar(page, /Cloud worker/);
          await expect.poll(() => systemsTitle(page).textContent()).toBe("Cloud worker");
          expect(await position()).toBe(initialY);
        },
      );
    },
  );
  it("opens on the fleet overview at phone width and shows a screen only on request", async () => {
    await suite.withPage(
      {
        locale: "en-US",
        serviceWorkers: "block",
        viewport: { width: 390, height: 844 },
        hasTouch: true,
      },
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
              { id: "worker-one", type: "worker", label: "Cloud worker", status: "available" },
            ],
          },
          "desktop.observe": observe("sizing"),
        });
        await page.goto(suite.server.baseUrl + "new");
        await installScriptedRfbServer(page);
        await page.evaluate(() => window.openclawControlUi!.navigate("systems"));
        const systems = page.locator("openclaw-systems-page");
        const viewer = systems.locator("openclaw-desktop-panel");
        await systems.locator("button.systems-card").first().waitFor();
        expect(await systemsTitle(page).textContent()).toBe("Command center");
        expect(await systems.locator(".systems-band").isVisible()).toBe(true);
        expect(await viewer.count()).toBe(0);

        await openMachineCard(page, "Gateway machine");
        expect(await viewer.count()).toBe(0);
        expect(await gateway.getRequests("desktop.observe")).toHaveLength(0);
        await systems
          .locator(".systems-screen")
          .getByText("Screen sharing is ready.", { exact: true })
          .waitFor();
        await screenAction(page, "View screen").click();
        expect((await gateway.waitForRequest("desktop.observe")).params).toEqual({
          source: { kind: "host" },
          control: false,
        });
        await viewer.waitFor();

        await page.evaluate(() => {
          window.openclawControlUi!.navigate("dashboards");
        });
        await expect.poll(() => systems.isVisible()).toBe(false);
        await page.evaluate(() => {
          window.openclawControlUi!.navigate("systems");
        });
        await expect.poll(() => systemsTitle(page).textContent()).toBe("Gateway machine");
        await viewer.waitFor();

        await screenAction(page, "Hide screen").click();
        await expect.poll(() => viewer.count()).toBe(0);
        await page.setViewportSize({ width: 1280, height: 900 });
        await screenAction(page, "View screen").waitFor();
        expect(await viewer.count()).toBe(0);
      },
    );
  });

  it.each([390, 1440])(
    "shows machine information without loading sessions at %ipx",
    async (width) => {
      await suite.withPage(
        { viewport: { width, height: 844 }, hasTouch: width === 390 },
        async ({ page }) => {
          const gateway = await installSystemsGateway(page, 0);
          await page.goto(suite.server.baseUrl + "systems");
          const systems = page.locator("openclaw-systems-page");
          const card = systems.getByRole("button", { name: /Gateway machine/ });
          await card.waitFor();
          expect(await systems.textContent()).not.toMatch(/sessions?\b/i);
          await card.click();
          await systems.getByRole("region", { name: "Connection" }).waitFor();
          expect(await systems.textContent()).not.toMatch(/sessions?\b/i);
          if (width === 390) {
            await page.getByRole("button", { name: "Expand sidebar", exact: true }).tap();
            await page.getByRole("searchbox", { name: "Find a device…" }).waitFor();
          }
          expect(await gateway.getRequests("sessions.list")).toHaveLength(0);
          if (width === 1440) {
            await page.locator('[data-navigation-view="sessions"]').click();
            await page
              .locator('.sidebar-recent-session[data-session-key="agent:main:task-0"]')
              .waitFor();
            expect(await gateway.getRequests("sessions.list", { source: "sidebar" })).toHaveLength(
              1,
            );
          }
        },
      );
    },
  );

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
        const search = inventory.getByRole("searchbox", { name: "Find a device…" });
        await search.waitFor();
        await inventory.getByRole("button", { name: "Filter & sort devices" }).waitFor();
        const refresh = inventory.getByRole("button", { name: "Refresh devices" });
        await expect.poll(() => refresh.isEnabled()).toBe(true);
        expect(await refresh.evaluate((element) => getComputedStyle(element).opacity)).toBe("1");
        const reads = (await gateway.getRequests("environments.list")).length;
        await refresh.tap();
        await gateway.waitForRequest("environments.list", { after: reads });
        await search.fill("cloud");
        await expect
          .poll(() => inventory.locator(".systems-group .systems-machine").count())
          .toBe(1);
        await inventory.getByRole("button", { name: /Cloud worker/ }).tap();
        await expect.poll(() => systemsTitle(page).textContent()).toBe("Cloud worker");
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
        const machineMeta = inventory.locator('[data-group="machines"] .systems-machine__meta');
        await inventory.getByRole("button", { name: /Gateway Mac/ }).waitFor();

        await expect
          .poll(() => machineMeta.allTextContents())
          .toEqual(["Gateway · macOS 27.0.0", "macOS 27.0.0"]);
        await openFromSidebar(page, /Gateway Mac/);
        await expect.poll(() => systemsTitle(page).textContent()).toBe("Gateway Mac");
        const screen = page.locator("openclaw-systems-page .systems-screen");
        await screen.getByText("Screen Sharing is available", { exact: true }).waitFor();
        expect((await gateway.getRequests("environments.list"))[0]?.params).toEqual({
          includeDesktopSetup: true,
        });
        expect(await gateway.getRequests("config.patch")).toHaveLength(0);
        expect(await gateway.getRequests("desktop.observe")).toHaveLength(0);
        await inventory.getByRole("searchbox", { name: "Find a device…" }).fill("macOS");
        await expect
          .poll(() => inventory.locator(".systems-group .systems-machine").count())
          .toBe(2);
        expect(
          await page.locator("openclaw-systems-page .systems-chips li").allTextContents(),
        ).toContain("macOS 27.0.0");
        const systemReads = (await gateway.getRequests("system.info")).length;
        await gateway.deferNext("system.info");
        await inventory.getByRole("button", { name: "Refresh devices" }).click();
        await gateway.waitForRequest("system.info", { after: systemReads });
        await gateway.rejectDeferred("system.info", {
          code: "UNAVAILABLE",
          message: "Host information unavailable",
        });
        await expect
          .poll(() => machineMeta.allTextContents())
          .toEqual(["Gateway · macOS", "macOS 27.0.0"]);

        const enable = screen.getByRole("button", { name: "Enable desktop access in OpenClaw" });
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
        await screen.getByText("Desktop access is enabled", { exact: true }).waitFor();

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
        const view = screenAction(page, "View screen");
        await view.waitFor();
        expect(
          await gateway.getRequests("desktop.observe"),
          "the screen opens only when requested",
        ).toHaveLength(0);
        await view.click();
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
          await openMachineCard(page, "Gateway machine");
          const next = page.locator("openclaw-systems-page .systems-screen").getByRole("button", {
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

  it("scrolls the systems middle sidebar without moving the personal rail", async () => {
    await suite.withPage(
      {
        locale: "en-US",
        serviceWorkers: "block",
        viewport: { width: 1440, height: 900 },
      },
      async ({ page }) => {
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

  it("scrolls the command center and a machine page to their last content at 1440×800", async () => {
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1440, height: 800 } },
      async ({ page }) => {
        const nodes = ["Studio Mac", "Laptop", "Linux server", "Build box"];
        const nodeId = (label: string) => label.toLowerCase().replaceAll(" ", "-");
        await installSystemsGateway(page, 0, {
          "environments.list": {
            environments: [
              { id: "gateway", type: "local", label: "Gateway machine", status: "available" },
              { id: "node:offline", type: "node", label: "Offline laptop", status: "unavailable" },
              ...nodes.map((label) => ({
                id: "node:" + nodeId(label),
                type: "node",
                label,
                status: "available",
              })),
            ],
          },
          "node.list": {
            nodes: nodes.map((label) => ({
              nodeId: nodeId(label),
              displayName: label,
              connected: true,
              paired: true,
              hostStats: {
                cpuCount: 8,
                loadAverage: [2, 1, 1],
                memoryTotalBytes: 16 * 1024 ** 3,
                memoryFreeBytes: 8 * 1024 ** 3,
                diskTotalBytes: 1024 ** 4,
                diskAvailableBytes: 256 * 1024 ** 3,
                networkRxBytes: 1_000,
                networkTxBytes: 1_000,
                updatedAtMs: Date.now(),
              },
            })),
          },
        });
        await page.goto(suite.server.baseUrl + "systems");
        const content = page.locator("main.content");
        const cards = page.locator("openclaw-systems-page .systems-card");
        await expect.poll(() => cards.count()).toBe(5);
        const reachable = async (selector: string) => {
          const target = page.locator(selector).last();
          await target.waitFor();
          await page.locator("openclaw-systems-page .systems-workspace").hover();
          await page.mouse.wheel(0, 4000);
          await expect
            .poll(() =>
              target.evaluate((element) => {
                const main = element.closest("main")!.getBoundingClientRect();
                return element.getBoundingClientRect().bottom <= main.bottom + 1;
              }),
            )
            .toBe(true);
        };

        expect(
          await content.evaluate((element) => element.scrollHeight > element.clientHeight),
        ).toBe(true);
        await reachable("openclaw-systems-page .systems-card");
        await reachable("openclaw-systems-page .systems-offline-list");
        expect(await content.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
        const proof = async (name: string) => {
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            await page.screenshot({
              path: `${suite.artifactDir}/${name}.png`,
              animations: "disabled",
            });
          }
        };
        await proof("systems-scroll-overview-1440x800");

        await page.mouse.wheel(0, -4000);
        await openMachineCard(page, "Studio Mac");
        await reachable('.systems-chart-row[data-metric="network"]');
        await reachable("openclaw-systems-page .systems-chart-axis");
        await proof("systems-scroll-machine-1440x800");
      },
    );
  });

  it("loads the lazy workspace and keeps its machine selection after navigation", async () => {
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
      const worker = inventory.getByRole("button", { name: /Cloud worker/ });
      await worker.click();
      await expect.poll(() => systemsTitle(page).textContent()).toBe("Cloud worker");

      expect(await inventory.getByRole("button", { name: /worker history/ }).count()).toBe(0);
      expect(await inventory.locator('[data-group="workers"] .systems-machine').count()).toBe(1);
      await evaluateControlUiContext(page, (app) => app.navigate("usage"));
      await expect.poll(() => page.locator(".systems-sidebar").count()).toBe(0);
      await evaluateControlUiContext(page, (app) => app.navigate("systems"));
      await inventory.waitFor();
      await expect.poll(() => systemsTitle(page).textContent()).toBe("Cloud worker");
      expect(await worker.getAttribute("aria-pressed")).toBe("true");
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
      await inventory.getByRole("button", { name: "Refresh devices" }).click();
      await expect.poll(() => worker.count()).toBe(0);
      expect(await inventory.locator('[data-group="workers"]').count()).toBe(0);
      const missing = page.locator("openclaw-systems-page .systems-state");
      await missing
        .getByRole("heading", { name: "This device is no longer listed", exact: true })
        .waitFor();
      await missing.getByRole("button", { name: "Back to command center", exact: true }).click();
      await expect.poll(() => systemsTitle(page).textContent()).toBe("Command center");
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
