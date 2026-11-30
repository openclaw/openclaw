import type { Page } from "playwright";
import { expect, it } from "vitest";
import { waitForControlUiGatewayReconnecting } from "../test-helpers/control-ui-e2e-readiness.ts";
import {
  controlUiSessionUrl,
  defaultControlUiFeatureMethods,
  installMockGateway,
  pauseVirtualClock,
} from "../test-helpers/control-ui-e2e.ts";
import { navigationDrawerToggle } from "../test-helpers/control-ui-navigation.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { waitForMobileSidebarDrawerOpen } from "./session-management.test-support.ts";
import { catalogList } from "./sidebar-assertions.test-support.ts";
import { captureSidebarUiProof } from "./sidebar-customization.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Sidebar refresh availability" });
const catalogMethod = "sessions.catalog.list";
const suspensionError = {
  code: "UNAVAILABLE",
  message: "sessions.catalog.list unavailable during gateway suspension",
  retryable: true,
  details: { reason: "gateway-suspending", phase: "draining", method: catalogMethod },
};

async function reactivatePage(page: Page): Promise<void> {
  await pauseVirtualClock(page);
  await page.evaluate(() => {
    for (const value of ["hidden", "visible"]) {
      Object.defineProperty(document, "visibilityState", { configurable: true, value });
      document.dispatchEvent(new Event("visibilitychange"));
    }
  });
  await page.clock.fastForward(5_001);
  await page.clock.resume();
}

const catalog = (name: string) =>
  catalogList({
    id: "codex",
    label: "Codex",
    host: "Local Codex",
    thread: "synthetic-thread",
    name,
    status: "idle",
    archive: true,
  });

async function checkRefreshAvailability({ page }: { page: Page }) {
  await page.clock.install();
  const gateway = await installMockGateway(page, {
    featureMethods: [...defaultControlUiFeatureMethods, catalogMethod],
    methodResponses: { [catalogMethod]: catalog("Retained sample session") },
  });
  await page.goto(`${suite.server.baseUrl}new`);
  const sidebar = page.locator("openclaw-app-sidebar");
  const identity = page.locator(".sidebar-identity-card");
  const expectSuspending = async () => {
    await expect.poll(() => identity.getAttribute("aria-label")).toContain("Suspending…");
    expect(await sidebar.getByRole("alert").count()).toBe(0);
  };
  const retained = sidebar.getByText("Retained sample session", { exact: true });
  await retained.waitFor();
  await gateway.setMethodResponse(catalogMethod, { __mockError: suspensionError });
  const beforeSuspension = await gateway.deferNext(catalogMethod);
  await gateway.emitGatewayEvent("gateway.suspension", { phase: "draining" });
  await reactivatePage(page);
  await gateway.waitForRequest(catalogMethod, { after: beforeSuspension });
  await gateway.rejectDeferred(catalogMethod, suspensionError);
  await expectSuspending();
  expect(await retained.isVisible()).toBe(true);
  const before = (await gateway.getRequests(catalogMethod)).length;
  await gateway.setMethodResponse(catalogMethod, catalog("Recovered sample session"));
  await pauseVirtualClock(page);
  await gateway.emitGatewayEvent("gateway.suspension", { phase: "accepting" });
  await page.clock.fastForward(5_001);
  await page.clock.resume();
  await sidebar.getByText("Recovered sample session", { exact: true }).waitFor();
  expect(await page.locator(".sidebar-shell__connection").count()).toBe(0);
  expect((await gateway.getRequests(catalogMethod)).length).toBe(before + 1);
  expect(await gateway.getSocketCount()).toBe(1);
  expect(await sidebar.getByRole("alert").count()).toBe(0);
}
suite.define(() => {
  it("keeps suspension in the footer and refreshes retained rows when admission reopens", () =>
    suite.withPage({ viewport: { width: 1440, height: 900 } }, checkRefreshAvailability));

  it.each([
    { width: 390, height: 844 },
    { width: 1280, height: 900 },
  ])(
    "keeps the retained session list controls reachable while reconnecting at $width pixels",
    async (viewport) => {
      const mobile = viewport.width === 390;
      await suite.withPage(
        { viewport, hasTouch: mobile, locale: "en-US", reducedMotion: "reduce" },
        async ({ page }) => {
          const now = Date.now();
          const sessions = Array.from({ length: 58 }, (_, index) =>
            createControlUiSessionRow(
              "agent:main:dashboard:release-review-" + index,
              "Release verification " + (index + 1),
              now - index * 60_000,
            ),
          );
          await page.addInitScript(() =>
            localStorage.setItem("openclaw:sidebar:sessions:grouping", "none"),
          );
          const gateway = await installMockGateway(page, {
            sessions,
            sessionKey: sessions[0]!.key,
          });
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessions[0]!.key));
          if (mobile) {
            await navigationDrawerToggle(page).tap();
            await waitForMobileSidebarDrawerOpen(page);
          }
          const scroller = page.locator(".sidebar-shell__body");
          const list = scroller.locator('[data-session-section="ungrouped"]');
          const size = () =>
            list
              .locator(".sidebar-session-window > [aria-setsize]")
              .first()
              .getAttribute("aria-setsize")
              .then(Number);
          await expect.poll(size).toBe(30);
          const before = await scroller.boundingBox();
          await gateway.setOnline(false);
          await gateway.closeLatest(1001, "Synthetic network interruption");
          await waitForControlUiGatewayReconnecting(page);
          const status = page.locator(".sidebar-shell__connection");
          await status.waitFor();
          expect(await scroller.boundingBox()).toEqual(before);
          await scroller.hover({ position: { x: 60, y: 260 } });
          for (const count of [45, 58]) {
            await page.mouse.wheel(0, 5_000);
            await expect.poll(size).toBe(count);
          }
          await page.mouse.wheel(0, 5_000);
          await expect
            .poll(() =>
              scroller.evaluate((el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 1),
            )
            .toBe(true);
          const collapse = list.getByRole("button", { name: "Collapse", exact: true });
          const last = list.locator('[data-session-key="' + sessions.at(-1)!.key + '"]');
          const link = last.locator(".sidebar-recent-session__link");
          await captureSidebarUiProof(suite, page, `reconnecting-end-${viewport.width}.png`);
          for (const control of [collapse, link]) {
            expect(
              await control.evaluate((el) => {
                const r = el.getBoundingClientRect();
                return [0.5, 0.95].every((fraction) =>
                  el.contains(
                    document.elementFromPoint(r.x + r.width / 2, r.y + r.height * fraction),
                  ),
                );
              }),
              "the reconnect status leaves the final controls hittable",
            ).toBe(true);
          }
          if (mobile) {
            await collapse.tap();
          } else {
            await collapse.click();
          }
          await expect.poll(size).toBe(30);
          expect(await status.isVisible()).toBe(true);
        },
      );
    },
  );
});
