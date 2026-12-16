import { expect, it } from "vitest";
import { logbookStatus, logbookTimeline } from "../pages/plugin/logbook.test-support.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Logbook Analyze recovery" });
const analyzeMethod = "logbook.analyze.now";
const statusMethod = "logbook.status";

suite.define(() => {
  it("retains keyboard retry and keeps analysis and refresh failures independent", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const day = "2026-11-29";
      const reason = "analysis already running";
      const secondReason = "No new activity is ready to analyze.";
      const unconfirmed = "Synthetic Analyze acknowledgement unavailable.";
      const readFailure = "Logbook could not refresh.";
      const status = logbookStatus(day, { captureEnabled: false, pendingFrames: 2 });
      await page.clock.install({ time: new Date(day + "T12:00:00Z") });
      const gateway = await installMockGateway(page, {
        communityInvite: false,
        controlUiTabs: [{ group: "control", id: "logbook", label: "Logbook", pluginId: "logbook" }],
        methodResponses: {
          [statusMethod]: status,
          "logbook.timeline": logbookTimeline(day, [
            { title: "Review the release notes", detail: "Notes for the morning handoff." },
          ]),
        },
      });
      await page.goto(suite.server.baseUrl + "plugin?plugin=logbook&id=logbook");
      const view = page.locator(".logbook");
      const analyze = view.getByRole("button", { name: "Analyze now", exact: true });
      const refresh = view.getByRole("button", { name: "Refresh", exact: true });
      const buttonHasFocus = () => analyze.evaluate((button) => document.activeElement === button);
      const notice = (message: string) => view.getByText(message, { exact: true });
      await view.getByRole("button", { name: /Review the release notes/ }).click();
      await notice("Notes for the morning handoff.").waitFor();
      await page.mouse.move(2, 500);
      await view.getByRole("button", { name: "Previous day", exact: true }).focus();
      await page.keyboard.press("Tab");
      expect(await buttonHasFocus()).toBe(true);
      const first = await gateway.deferNext(analyzeMethod);
      await page.keyboard.press("Enter");
      expect((await gateway.waitForRequest(analyzeMethod, { after: first })).params).toEqual({});
      await expect.poll(() => analyze.isDisabled()).toBe(true);
      expect.soft(await buttonHasFocus()).toBe(true);
      await page.keyboard.press("Space");
      expect(await gateway.getRequests(analyzeMethod)).toHaveLength(1);

      const firstRead = await gateway.deferNext(statusMethod);
      await gateway.resolveDeferred(analyzeMethod, { started: false, reason });
      await notice(reason).waitFor();
      expect(await analyze.getAttribute("aria-describedby")).toBe("logbook-analysis-error");
      await gateway.waitForRequest(statusMethod, { after: firstRead });
      await gateway.resolveDeferred(statusMethod, { ...status, pendingFrames: 3 });
      await notice("3 frames queued").waitFor();
      expect(await notice(reason).isVisible()).toBe(true);
      expect(await buttonHasFocus()).toBe(true);
      expect(await notice("Notes for the morning handoff.").isVisible()).toBe(true);

      const second = await gateway.deferNext(analyzeMethod);
      await page.keyboard.press("Space");
      expect((await gateway.waitForRequest(analyzeMethod, { after: second })).params).toEqual({});
      await page.keyboard.press("Tab");
      const refreshHasFocus = () => refresh.evaluate((button) => document.activeElement === button);
      expect(await refreshHasFocus()).toBe(true);
      const failedRead = await gateway.deferNext("logbook.timeline");
      await gateway.rejectDeferred(analyzeMethod, { code: "UNAVAILABLE", message: unconfirmed });
      const outcome = page
        .locator('openclaw-toast-host [role="alert"]')
        .filter({ hasText: unconfirmed });
      await outcome.waitFor();
      expect(await outcome.textContent()).toContain("Couldn’t confirm that analysis started.");
      await gateway.waitForRequest("logbook.timeline", { after: failedRead });
      await gateway.rejectDeferred("logbook.timeline", {
        code: "UNAVAILABLE",
        message: readFailure,
      });
      await notice(readFailure).waitFor();
      expect(await notice(reason).count()).toBe(0);
      expect(await analyze.getAttribute("aria-describedby")).toBeNull();
      await page.clock.runFor(10_600);
      await outcome.waitFor({ state: "hidden" });
      expect(await notice(reason).count()).toBe(0);
      expect(await analyze.getAttribute("aria-describedby")).toBeNull();
      expect(await notice(readFailure).isVisible()).toBe(true);
      expect(await refreshHasFocus()).toBe(true);

      const confirmed = await gateway.deferNext(analyzeMethod);
      await page.keyboard.press("Shift+Tab");
      expect(await buttonHasFocus()).toBe(true);
      await page.keyboard.press("Enter");
      expect((await gateway.waitForRequest(analyzeMethod, { after: confirmed })).params).toEqual(
        {},
      );
      const confirmedRead = await gateway.deferNext("logbook.timeline");
      await gateway.resolveDeferred(analyzeMethod, { started: false, reason: secondReason });
      await gateway.waitForRequest("logbook.timeline", { after: confirmedRead });
      await gateway.rejectDeferred("logbook.timeline", {
        code: "UNAVAILABLE",
        message: readFailure,
      });
      await notice(secondReason).waitFor();
      expect(await analyze.getAttribute("aria-describedby")).toBe("logbook-analysis-error");
      expect(await notice(readFailure).isVisible()).toBe(true);

      const last = await gateway.deferNext(analyzeMethod);
      expect(await buttonHasFocus()).toBe(true);
      await page.keyboard.press("Enter");
      expect((await gateway.waitForRequest(analyzeMethod, { after: last })).params).toEqual({});
      const lastRead = await gateway.deferNext(statusMethod);
      await gateway.resolveDeferred(analyzeMethod, { started: true });
      await gateway.waitForRequest(statusMethod, { after: lastRead });
      await notice(secondReason).waitFor({ state: "hidden" });
      expect(await notice(readFailure).isVisible()).toBe(true);
      await gateway.resolveDeferred(statusMethod, { ...status, analysisRunning: true });
      await notice("Analyzing…").waitFor();
      expect(await notice(readFailure).count()).toBe(0);
      expect(await buttonHasFocus()).toBe(true);
      expect(await view.locator(".logbook__day").textContent()).toBe(day);
      expect(await notice("Notes for the morning handoff.").isVisible()).toBe(true);
    });
  });
});
