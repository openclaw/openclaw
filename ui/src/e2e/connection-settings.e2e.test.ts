import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e-defaults.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { deviceSystemInfo } from "../test-helpers/devices-fixtures.ts";
import { pageRunner } from "./config-composer-fixtures.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI connection settings mocked Gateway E2E",
  startServerBeforeBrowser: true,
});
const withPage = pageRunner(suite, createControlUiE2eContextOptions);
const button = (section: Locator, name: string) =>
  section.getByRole("button", { name, exact: true });
const field = (section: Locator, name: string) => section.getByLabel(name, { exact: true });
const connected = (section: Locator) => section.getByText("Connected", { exact: true }).waitFor();

async function openConnection(page: Page, authMode: "token" | "trusted-proxy") {
  const gateway = await installMockGateway(page, { authMode });
  await page.goto(`${suite.server.baseUrl}settings/connection`);
  const connection = settingsSection(page, "Connection");
  await connected(connection);
  return { gateway, connection };
}

function settingsSection(page: Page, title: string): Locator {
  return page.locator("openclaw-connection-page .settings-section").filter({
    has: page.locator(".settings-section__heading").getByText(title, { exact: true }),
  });
}

suite.define(() => {
  it("keeps host details in place when a pending ping fails", async () => {
    await withPage(async ({ page }) => {
      const gateway = await installMockGateway(page, {
        deferredMethods: ["last-heartbeat"],
        featureMethods: [...defaultControlUiFeatureMethods, "last-heartbeat"],
      });
      await page.goto(`${suite.server.baseUrl}settings/connection`);
      await gateway.waitForRequest("last-heartbeat");
      const host = page.locator("#settings-connection-host");
      await host.waitFor();
      const top = await host.evaluate((element) => element.getBoundingClientRect().top);
      await gateway.rejectDeferred("last-heartbeat", { message: "Ping failed" });
      await page.getByRole("status").filter({ hasText: "Last ping failed." }).waitFor();
      expect(await host.evaluate((element) => element.getBoundingClientRect().top)).toBe(top);
    });
  });

  it("keeps uptime beside the machine name and lets host facts use the entire phone row", async () => {
    await withPage(async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      const machineName = "regional-engineering-relay-west-01";
      await installMockGateway(page, {
        methodResponses: {
          "system.info": { ...deviceSystemInfo, machineName, lanAddress: "2001:db8:1234:5678::1" },
        },
      });
      await page.goto(`${suite.server.baseUrl}settings/connection`);
      const host = page.locator("#settings-connection-host .settings-row");
      await host.getByText(machineName, { exact: true }).waitFor();
      const middle = (element: Element) => {
        const rect = element.getBoundingClientRect();
        return rect.top + rect.height / 2;
      };
      const uptime = host.locator(".settings-row__control");
      expect(
        Math.abs(
          (await host.locator(".settings-row__title").evaluate(middle)) -
            (await uptime.evaluate(middle)),
        ),
      ).toBeLessThan(1);
      const end = (element: Element) => element.getBoundingClientRect().right;
      expect(await host.locator(".connection-facts").evaluate(end)).toBe(
        await uptime.evaluate(end),
      );
    });
  });

  it("persists the default session without applying a connection draft", async () => {
    await withPage(async ({ page }) => {
      const { gateway, connection } = await openConnection(page, "trusted-proxy");
      const session = settingsSection(page, "Browser");
      const socketCount = await gateway.getSocketCount();
      const url = field(connection, "Gateway URL");
      const originalUrl = await url.inputValue();
      const apply = button(connection, "Apply and reconnect");

      await url.fill("wss://other-gateway.example.test");
      await apply.waitFor();
      await field(connection, "Gateway secret").waitFor();
      const defaultSession = field(session, "Default session");
      const savedSession = "agent:main:saved-default";
      await defaultSession.fill(savedSession);
      await button(session, "Save").click();
      await session.getByText("Saved", { exact: true }).waitFor();
      expect(await gateway.getSocketCount()).toBe(socketCount);
      expect(await url.inputValue()).toBe("wss://other-gateway.example.test");
      expect(await apply.isVisible()).toBe(true);

      await page.reload();
      await connected(connection);
      await expect.poll(() => defaultSession.inputValue()).toBe(savedSession);
      expect(await url.inputValue()).toBe(originalUrl);
      expect(await button(session, "Save").count()).toBe(0);
    });
  });

  it("keeps Gateway settings help unobstructed and retries from the page on phones", async () => {
    await withPage(async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      const gateway = await installMockGateway(page, {
        deviceToken: "synthetic-saved-browser",
        awaitInitialRoster: false,
      });
      await page.goto(suite.server.baseUrl + "settings/connection");
      const connection = settingsSection(page, "Connection");
      await connected(connection);
      const pending = await gateway.deferNext("connect");
      await button(connection, "Reconnect").click();
      await gateway.waitForRequest("connect", { after: pending });
      await gateway.rejectDeferred("connect", {
        message: "protocol mismatch: synthetic fixture",
        details: { code: "PROTOCOL_MISMATCH" },
      });
      const retry = button(connection, "Retry connection");
      await retry.waitFor();
      const help = page.locator("main.content").getByText("Manage how this browser connects", {
        exact: false,
      });
      expect(await help.isVisible()).toBe(true);
      expect(await page.locator(".topbar .mobile-header__notices").count()).toBe(0);
      const beforeRetry = (await gateway.getRequests("connect")).length;
      await retry.click();
      await gateway.waitForRequest("connect", { after: beforeRetry });
      await connected(connection);
    });
  });

  it("switches Gateway targets while the original connection is still retrying", async () => {
    await withPage(async ({ page }) => {
      const { gateway, connection } = await openConnection(page, "token");
      const connectsBeforeRetry = (await gateway.getRequests("connect")).length;
      await gateway.deferNext("connect");
      await gateway.closeLatest(1006, "Original Gateway unavailable");
      await gateway.waitForRequest("connect", { after: connectsBeforeRetry });
      expect(await button(connection, "Reconnecting…").isDisabled()).toBe(true);

      // Leave the original handshake unanswered while connecting to the replacement target.
      const socketCount = await gateway.getSocketCount();
      const replacementUrl = "ws://127.0.0.1:19998";
      await field(connection, "Gateway URL").fill(replacementUrl);
      const apply = button(connection, "Apply and reconnect");
      await apply.click();
      await connected(connection);
      expect(await gateway.getSocketCount()).toBe(socketCount + 1);
      expect((await gateway.getSocketUrls()).at(-1)).toBe(replacementUrl);
      await gateway.resolveDeferred("connect");
      expect(await field(connection, "Gateway URL").inputValue()).toBe(replacementUrl);
      expect(await apply.count()).toBe(0);
    });
  });
});
