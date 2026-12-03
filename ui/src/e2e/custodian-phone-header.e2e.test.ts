// Control UI tests cover the Custodian page's phone header against a mocked Gateway.
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { GATEWAY_SERVER_CAPS } from "../../../packages/gateway-protocol/src/server-capabilities.js";
import {
  installMockGateway,
  type ControlUiMockGatewayScenario,
} from "../test-helpers/control-ui-e2e.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI Custodian phone header mocked Gateway E2E",
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) => `Playwright Chromium is unavailable at ${executablePath}`,
});
const phone = {
  ...createControlUiE2eContextOptions(),
  viewport: { width: 390, height: 844 },
};
const wizard = {
  sessionId: "e2e-phone-header",
  reply: "Paste the provider credential to continue.",
  action: "none",
  sensitive: true,
  wizardInputPending: true,
  step: { id: "credential", type: "text", message: "Credential", sensitive: true },
};

function install(page: Page, scenario: ControlUiMockGatewayScenario = {}) {
  return installMockGateway(page, {
    ...scenario,
    featureCapabilities: [GATEWAY_SERVER_CAPS.SYSTEM_AGENT_WIZARD_CANCEL],
    featureMethods: [
      "chat.metadata",
      "chat.startup",
      "openclaw.chat",
      "openclaw.chat.history",
      "openclaw.changes.list",
    ],
    methodResponses: {
      "openclaw.chat.history": { turns: [] },
      "openclaw.changes.list": {
        entries: [
          {
            id: "config-audit:phone",
            at: 1_700_000_000_000,
            kind: "config-write",
            source: "config-rpc",
            summary: "Updated the default model",
          },
        ],
      },
      "openclaw.chat": wizard,
      ...scenario.methodResponses,
    },
  });
}

async function expectInViewport(page: Page, locator: Locator) {
  await locator.waitFor();
  const box = await locator.boundingBox();
  const viewport = page.viewportSize()!;
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height);
}

suite.define(() => {
  it("reveals the completed New agent welcome above the composer after loading history", async () => {
    await suite.withPage(phone, async ({ page }) => {
      const gateway = await install(page, {
        operatorScopes: ["operator.admin", "operator.read", "operator.write"],
        deferredMethods: ["openclaw.chat"],
        methodResponses: {
          "openclaw.chat.history": {
            turns: Array.from({ length: 16 }, (_, index) => ({
              role: index % 2 ? "assistant" : "user",
              text: "Earlier fieldwork conversation " + index,
              at: 1_700_000_000_000 + index,
            })),
          },
        },
      });
      await page.goto(suite.server.baseUrl + "custodian?intent=new-agent");
      await gateway.waitForRequest("openclaw.chat");
      const messages = page.locator(".custodian__messages");
      await messages.getByText("Earlier fieldwork conversation 15", { exact: true }).waitFor();
      await gateway.resolveDeferred("openclaw.chat", {
        sessionId: "e2e-new-agent-roles",
        reply:
          "Pick a role or describe your own.\n\n1. Chief of staff\n2. Researcher\n3. Writer\n4. Reviewer\n5. A small team\n6. Something custom",
        action: "none",
      });
      const lastRole = messages.getByText("Something custom", { exact: true });
      await lastRole.waitFor();
      await expect
        .poll(() =>
          lastRole.evaluate((element) => {
            const bounds = element.getBoundingClientRect();
            const region = element.closest(".custodian__messages")!.getBoundingClientRect();
            return bounds.top >= region.top && bounds.bottom <= region.bottom;
          }),
        )
        .toBe(true);
      await messages.evaluate((element) => {
        element.scrollTop = 0;
      });
      await page.locator(".custodian-surface textarea").fill("Keep this draft");
      expect(await messages.evaluate((element) => element.scrollTop)).toBe(0);
      expect(await gateway.getRequests("openclaw.chat")).toHaveLength(1);
    });
  });

  it("moves History to the top bar and keeps the wizard's cancel on screen", async () => {
    await suite.withPage(phone, async ({ page }) => {
      await install(page);
      await page.goto(`${suite.server.baseUrl}custodian`);

      const history = page.locator(".topbar").getByRole("button", { name: "History", exact: true });
      await expectInViewport(page, history);
      expect(await page.locator(".custodian__header .btn").count()).toBe(0);
      await page
        .getByRole("heading", { name: "OpenClaw", level: 1 })
        .waitFor({ state: "attached" });

      await history.click();
      await page
        .getByRole("region", { name: "Recent changes" })
        .getByText("Updated the default model")
        .waitFor();
      expect(await history.getAttribute("aria-expanded")).toBe("true");
      await history.click();
      await page.getByRole("region", { name: "Recent changes" }).waitFor({ state: "detached" });

      const cancel = page.locator(".custodian__wizard-cancel");
      await expectInViewport(page, cancel);
      await cancel.click();
      await page.locator(".custodian__wizard-cancel").waitFor();

      await page.setViewportSize({ width: 641, height: 844 });
      await page.locator(".custodian__header .custodian__history-toggle").waitFor();
      expect(await page.locator(".topbar .custodian__history-toggle").count()).toBe(0);
      await page.setViewportSize({ width: 390, height: 844 });
      await expectInViewport(page, history);

      await page.setViewportSize({ width: 1280, height: 800 });
      await page.locator(".custodian__header .custodian__history-toggle").waitFor();
      expect(await page.locator(".topbar .custodian__history-toggle").count()).toBe(0);
    });
  });

  it("keeps long change paths and Send inside the phone column", async () => {
    await suite.withPage(phone, async ({ page }) => {
      const path =
        "channels.discord.accounts.production.guilds.123456789012345678.channels.234567890123456789.requireMention";
      await install(page, {
        methodResponses: {
          "openclaw.chat": { sessionId: "atlas-history", reply: "Ready.", action: "none" },
          "openclaw.changes.list": {
            entries: [
              {
                id: "config-audit:long-path",
                at: 1_700_000_000_000,
                kind: "config-write",
                source: "config-rpc",
                summary: "Configuration updated: " + path,
                changedPaths: [path],
              },
            ],
          },
        },
      });
      await page.goto(`${suite.server.baseUrl}custodian`);
      const composer = page.locator(".custodian-surface textarea");
      await composer.fill("Unsent draft");
      const send = page.locator(".custodian-surface .chat-send-btn");
      const history = page.getByRole("button", { name: "History", exact: true });
      await history.click();
      const panel = page.getByRole("region", { name: "Recent changes" });
      await panel.locator("summary").click();
      const code = panel.locator("code");
      await expectInViewport(page, panel);
      await expectInViewport(page, code);
      expect(await code.textContent()).toBe(path);
      const gutters = await send.evaluate((button) => {
        const field = button.closest(".agent-chat__input")!.getBoundingClientRect();
        const action = button.getBoundingClientRect();
        return [field.right - action.right, field.bottom - action.bottom];
      });
      expect(gutters[0]).toBe(gutters[1]);
      await expectInViewport(page, send);
      await history.click();
      expect(await composer.inputValue()).toBe("Unsent draft");
    });
  });

  it.each([420, 360])(
    "keeps startup Retry usable with History open at 390 × %i",
    async (height) => {
      await suite.withPage({ ...phone, viewport: { width: 390, height } }, async ({ page }) => {
        const gateway = await install(page, {
          deferredMethods: ["openclaw.chat"],
          methodResponses: {
            "openclaw.changes.list": {
              entries: Array.from({ length: 12 }, (_, index) => ({
                id: "config-audit:startup-" + index,
                at: 1_700_000_000_000 - index,
                kind: "config-write",
                source: "config-rpc",
                summary: "Updated installation setting " + (index + 1),
              })),
            },
          },
        });
        await page.goto(suite.server.baseUrl + "custodian");
        await gateway.waitForRequest("openclaw.chat");
        const history = page.getByRole("button", { name: "History", exact: true });
        await history.click();
        const changes = page.getByRole("region", { name: "Recent changes" });
        await changes.getByText("Updated installation setting 1", { exact: true }).waitFor();
        const composer = page.locator(".custodian-surface textarea");
        await composer.fill("Keep this draft");
        await page.evaluate(() => document.fonts.ready);
        const before = (await composer.boundingBox())!.y;

        const error =
          "OpenClaw requires working inference: The AI service is having trouble. Please try again in a moment.";
        await gateway.rejectDeferred("openclaw.chat", { code: "UNAVAILABLE", message: error });
        const alert = page.getByRole("alert").filter({ hasText: error });
        const retry = alert.getByRole("button", { name: "Retry", exact: true });
        await alert.waitFor();
        expect(
          await alert.evaluate((element) => {
            const { left, right, top, bottom } = element.getBoundingClientRect();
            return (
              element.contains(document.elementFromPoint(left + 5, top + 5)) &&
              element.contains(document.elementFromPoint(right - 5, bottom - 5))
            );
          }),
        ).toBe(true);
        expect(Math.abs((await composer.boundingBox())!.y - before)).toBeLessThanOrEqual(1);
        const [alertBox, composerBox] = await Promise.all([
          alert.boundingBox(),
          page.locator(".custodian-surface > .agent-chat__composer-shell").boundingBox(),
        ]);
        const gap = composerBox!.y - (alertBox!.y + alertBox!.height);
        expect(gap).toBeGreaterThanOrEqual(0);
        expect(gap).toBeLessThanOrEqual(32);
        expect(await composer.evaluate((editor) => editor === document.activeElement)).toBe(true);
        expect(await history.getAttribute("aria-expanded")).toBe("true");
        const list = changes.locator(".custodian__change-list");
        const entry = list.getByText("Updated installation setting 2", { exact: true });
        await entry.scrollIntoViewIfNeeded();
        expect(
          await entry.evaluate((element) => {
            const { top, bottom } = element.getBoundingClientRect();
            const window = element.closest(".custodian__change-list")!.getBoundingClientRect();
            return top >= window.top && bottom <= window.bottom;
          }),
        ).toBe(true);
        await list.hover();
        await page.mouse.wheel(0, -500);
        await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBe(0);

        await gateway.deferNext("openclaw.chat");
        await retry.click();
        await expect.poll(async () => (await gateway.getRequests("openclaw.chat")).length).toBe(2);
        await gateway.resolveDeferred("openclaw.chat", {
          sessionId: "retry-with-history",
          reply: "Ready again.",
          action: "none",
        });
        await page.getByText("Ready again.", { exact: true }).waitFor();
        expect(await composer.inputValue()).toBe("Keep this draft");
        expect(await history.getAttribute("aria-expanded")).toBe("true");
      });
    },
  );

  it("keeps setup mode's exit and History in the page", async () => {
    await suite.withPage(phone, async ({ page }) => {
      await install(page);
      await page.goto(`${suite.server.baseUrl}custodian?onboarding=1`);

      await page.locator(".custodian__header--minimal").waitFor();
      await expectInViewport(page, page.locator(".custodian__header .custodian__history-toggle"));
      expect(await page.locator(".topbar .custodian__history-toggle").count()).toBe(0);
      await expectInViewport(page, page.locator(".custodian__wizard-cancel"));

      const exit = page.getByRole("button", { name: "Exit setup", exact: true });
      await expectInViewport(page, exit);
      await exit.click();
      await page.waitForURL((url) => !url.pathname.endsWith("/custodian"));
    });
  });
});
