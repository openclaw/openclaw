import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import type { UiSettings } from "../app/settings.ts";
import { openChatDashboardMenu, selectChatLayoutAction } from "../test-helpers/chat-layout-menu.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiBundledSettingsStorageKey,
  controlUiSessionUrl,
  installMockGateway,
  type MockGatewayControls,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "shared dashboard presentation defaults" });
const key = "agent:main:dashboard:9a1b2c3d-1234-4567-8901-234567890abc";
const sessionId = "dashboard-presentation-session";
const defaultAction = '[data-value="dashboard-default"]';
const defaultStatus = '[data-menu-status="dashboard-default"]';
async function openDashboard(page: Page) {
  const gateway = await installMockGateway(page, {
    sessionKey: key,
    sessions: [
      {
        key,
        agentId: "main",
        sessionId,
        kind: "direct",
        displayName: "Shared dashboard",
        boardFace: "dashboard",
        boardPresentation: "split",
        updatedAt: Date.now(),
      },
    ],
    operatorScopes: ["operator.read", "operator.write"],
    featureMethods: [
      "board.get",
      "chat.metadata",
      "chat.startup",
      "sessions.patch",
      "sessions.list",
      "sessions.describe",
      "sessions.resolve",
      "sessions.subscribe",
    ],
    methodResponses: {
      "board.get": {
        sessionKey: key,
        revision: 1,
        tabs: [{ tabId: "main", title: "Overview", position: 0, chatDock: "right" }],
        widgets: [],
      },
    },
  });
  const url = new URL(controlUiSessionUrl(suite.server.baseUrl, key, "dashboard"));
  url.searchParams.set("dashboard", "expanded");
  await page.goto(url.href);
  await page.locator("openclaw-board-view").waitFor();
  return gateway;
}

async function openDefaultAction(page: Page) {
  const menu = await openChatDashboardMenu(page);
  const action = menu.locator(defaultAction);
  await action.waitFor({ state: "visible" });
  return action;
}

async function saveDefault(page: Page, gateway: MockGatewayControls) {
  await selectChatLayoutAction(page, "Use current view as default");
  const saved = await gateway.waitForRequest("sessions.patch", {
    match: { boardPresentation: "expanded" },
  });
  expect(saved.params).toMatchObject({
    key,
    agentId: "main",
    expectedSessionId: sessionId,
    boardPresentation: "expanded",
  });
  const message = page.getByText("Dashboard default saved for future opens.", { exact: true });
  await message.waitFor();
  return message;
}

async function presentationOverride(page: Page) {
  return await page.evaluate(
    ({ storageKey, sessionKey }) => {
      const settings = JSON.parse(localStorage.getItem(storageKey) ?? "{}") as Partial<UiSettings>;
      return settings.sidebarSessionLayouts?.[sessionKey]?.dashboardPresentationOverride;
    },
    { storageKey: controlUiBundledSettingsStorageKey(suite.server.baseUrl), sessionKey: key },
  );
}

suite.define(() => {
  it("keeps a rejected dashboard default save retryable", async () => {
    await suite.withPage(
      { viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" },
      async ({ page }) => {
        await page.clock.install();
        const gateway = await openDashboard(page);
        const patchCount = await gateway.deferNext("sessions.patch");
        await selectChatLayoutAction(page, "Use current view as default");
        await gateway.waitForRequest("sessions.patch", { after: patchCount });
        await gateway.resolveDeferred("sessions.patch", {
          __mockError: {
            code: "UNAVAILABLE",
            message: "Synthetic dashboard save refusal",
            details: { reference: "synthetic-default-diagnostic" },
          },
        });
        const toast = page.locator('openclaw-toast-host [role="alert"]').filter({
          hasText: "OpenClaw couldn’t confirm the dashboard default was saved.",
        });
        await toast.waitFor();
        expect(
          await page
            .locator(".chat-topbar-notices")
            .getByText("Synthetic dashboard save refusal")
            .count(),
        ).toBe(0);
        expect(await toast.textContent()).toContain("Synthetic dashboard save refusal");
        const frame = await takeControlUiScreenshotFrame(page, page.locator(".shell"), [toast], {
          animations: "disabled",
          elements: [toast],
        });
        await writeFile(path.join(suite.artifactDir, "dashboard-default-failure.png"), frame.png);
        await writeFile(
          path.join(suite.artifactDir, "dashboard-default-failure-crop.png"),
          frame.elements[0]!.png,
        );
        const disclosure = toast.locator("details > summary");
        await disclosure.press("Enter");
        await toast.getByText("synthetic-default-diagnostic", { exact: false }).waitFor();
        expect(await toast.getByRole("button", { name: "Copy error", exact: true }).count()).toBe(
          1,
        );
        await page.clock.runFor(11_000);
        await toast.waitFor({ state: "visible" });
        await disclosure.blur();
        await page.mouse.move(2, 898);
        await page.clock.runFor(10_500);
        expect(await toast.count()).toBe(0);
        await saveDefault(page, gateway);
        expect(await toast.count()).toBe(0);
        expect(await gateway.getRequests("sessions.patch")).toHaveLength(2);
      },
    );
  });

  it("offers the same Dashboard options action on mobile without persisting deep-link intent", async () => {
    await suite.withPage({ viewport: { width: 390, height: 844 } }, async ({ page }) => {
      const gateway = await openDashboard(page);
      const chat = page.locator(".sidebar-region__primary");
      await chat.waitFor({ state: "visible" });
      await page.locator(".chat-mobile-host openclaw-board-view").waitFor();
      expect(await presentationOverride(page)).toBeUndefined();
      await selectChatLayoutAction(page, "Focus");
      await page
        .locator(".chat-mobile-host__header")
        .getByRole("button", { name: "Restore", exact: true })
        .waitFor();
      expect(await presentationOverride(page)).toBeUndefined();
      await selectChatLayoutAction(page, "Restore split");
      await page
        .locator(".chat-mobile-host__header")
        .getByRole("button", { name: "Expand Side panel", exact: true })
        .waitFor();
      await page.setViewportSize({ width: 1440, height: 1000 });
      await chat.waitFor({ state: "hidden" });
      expect(await presentationOverride(page)).toBeUndefined();
      await page.setViewportSize({ width: 390, height: 844 });
      await chat.waitFor({ state: "visible" });
      await page.getByRole("button", { name: "Dashboard options", exact: true }).waitFor();
      await openDefaultAction(page);
      expect(
        await page
          .getByRole("menuitem", {
            name: /^(Swap Chat and Dashboard|Expand Dashboard|Restore split)$/,
          })
          .count(),
      ).toBe(0);
      const savedMessage = await saveDefault(page, gateway);
      const savedToast = page.getByRole("status").filter({ has: savedMessage });
      await savedToast.getByRole("button", { name: "Dismiss", exact: true }).click();
      await savedToast.waitFor({ state: "hidden" });
      await expect.poll(() => page.locator(defaultAction).count()).toBe(0);
      const savedTrigger = page.getByRole("button", { name: "Dashboard options", exact: true });
      await savedTrigger.focus();
      await savedTrigger.press("ArrowDown");
      const savedMenu = page.getByRole("menu", { name: "Dashboard options", exact: true });
      await savedMenu.waitFor();
      await savedMenu.locator(defaultStatus).waitFor({ state: "visible" });
      expect(await savedMenu.getByRole("menuitem").getAttribute("aria-disabled")).toBe("true");
      expect(await savedMenu.locator(defaultStatus).textContent()).toContain(
        "This is the default view",
      );
      expect(
        (await savedTrigger.evaluate((element) => element === document.activeElement)) ||
          (await savedMenu.evaluate((element) => element.contains(document.activeElement))),
      ).toBe(true);
      await page.keyboard.press("Escape");
      await savedMenu.waitFor({ state: "hidden" });
      expect(await savedTrigger.evaluate((element) => element === document.activeElement)).toBe(
        true,
      );
      expect(await gateway.getRequests("sessions.patch")).toHaveLength(1);
      expect(await presentationOverride(page)).toBeUndefined();
    });
  });
});
