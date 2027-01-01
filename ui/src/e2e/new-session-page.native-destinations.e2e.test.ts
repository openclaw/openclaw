import type { Page } from "playwright";
import { expect, it } from "vitest";
import {
  waitForControlUiGatewayReady,
  waitForControlUiGatewayReconnecting,
} from "../test-helpers/control-ui-e2e-readiness.ts";
import { controlUiBundledSettingsStorageKey } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eContextOptions } from "./control-ui-e2e-suite.test-support.ts";
import {
  TERMINAL_START_FEATURE_METHODS,
  cliAgentCatalog,
} from "./new-session-page.native-terminal.test-support.ts";
import { bounds, createPageOpener } from "./new-session-page.scenario.test-support.ts";
import {
  createNewSessionPageE2eSuite,
  installMockGateway,
  navigateInApp,
  pollLocatorText,
  WORKSPACE,
  pollAttribute,
} from "./new-session-page.test-support.ts";

const suite = createNewSessionPageE2eSuite();
const openPage = createPageOpener(suite);
type Scenario = NonNullable<Parameters<typeof installMockGateway>[1]>;
const nativeGateway = (page: Page, catalog: unknown, options: Scenario = {}) =>
  installMockGateway(page, {
    cliAgentsEnabled: true,
    featureMethods: [...TERMINAL_START_FEATURE_METHODS],
    ...options,
    methodResponses: {
      "sessions.catalog.list": { catalogs: [catalog] },
      ...options.methodResponses,
    },
  });

const hostChip = (page: Page) => page.getByRole("button", { name: /^Where: / });
const folderChip = (page: Page) => page.locator("#new-session-project-trigger");

async function useRemoteFolder(page: Page, folder: string) {
  await folderChip(page).click();
  const path = page.getByRole("textbox", { name: "Absolute path on device" });
  await path.fill(folder);
  await path.press("Enter");
  await path.waitFor({ state: "hidden" });
}

async function expectAlignedPlaceRow(page: Page) {
  const composer = await bounds(page.locator(".new-session-page__composer > .agent-chat__input"));
  const tray = await bounds(page.locator(".new-session-page__context-tray"));
  const host = await bounds(hostChip(page));
  const folder = await bounds(folderChip(page));
  expect(host.y).toBeGreaterThanOrEqual(composer.y + composer.height);
  expect(folder.y).toBe(host.y);
  expect(folder.height).toBe(host.height);
  expect(folder.x).toBeGreaterThanOrEqual(host.x + host.width);
  expect(folder.x + folder.width).toBeLessThanOrEqual(tray.x + tray.width);
  expect(folder.y + folder.height).toBeLessThanOrEqual(tray.y + tray.height);
}

suite.define(() => {
  it("replaces a native draft with the main terminal and keeps the dock independent", async () => {
    const page = await openPage({
      ...createControlUiE2eContextOptions(),
      viewport: { width: 1440, height: 1000 },
    });
    const gateway = await nativeGateway(
      page,
      { ...cliAgentCatalog(true), id: "codex", label: "Codex" },
      {
        terminalEnabled: true,
        workspace: WORKSPACE,
        operatorScopes: ["operator.read", "operator.write", "operator.admin"],
        methodResponses: {
          "sessions.catalog.startTerminal": {
            sessionId: "native-cli",
            agentId: "main",
            shell: "codex",
            cwd: WORKSPACE,
            confined: false,
          },
        },
      },
    );

    await page.goto(`${suite.server.baseUrl}new?agent=main&catalog=codex`);
    const historyLength = await page.evaluate(() => history.length);
    await page.locator(".new-session-page__message").fill("Explain the project architecture");
    await page.locator(".new-session-page__message").press("Enter");
    await page.waitForURL(`${suite.server.baseUrl}terminal/native-cli`);
    const terminalPage = page.locator("openclaw-terminal-page");
    await terminalPage.locator(".tp-host canvas").waitFor();
    await terminalPage.locator(".tabstrip-tab.is-live").waitFor();
    expect(await page.locator(".new-session-page__message").count()).toBe(0);
    expect(await page.locator("openclaw-app-sidebar").isVisible()).toBe(true);
    expect(await page.evaluate(() => history.length)).toBe(historyLength);
    const dock = page.locator("openclaw-terminal-panel").filter({
      has: page.locator(".tp-host"),
    });
    expect(await page.locator("openclaw-terminal-panel .tp-header:visible").count()).toBe(1);
    expect((await gateway.waitForRequest("sessions.catalog.startTerminal")).params).toMatchObject({
      catalogId: "codex",
      initialMessage: "Explain the project architecture",
    });
    expect(await gateway.getRequests("terminal.attach")).toHaveLength(0);
    expect(await gateway.getRequests("terminal.open")).toHaveLength(0);

    await navigateInApp(page, "chat");
    await page.locator(".agent-chat__composer-combobox textarea").waitFor();
    expect(await terminalPage.count()).toBe(0);
    expect(await gateway.getRequests("terminal.close")).toHaveLength(0);
    await page.keyboard.press("Control+Backquote");
    await dock.locator(".tp-session.is-current").click();
    await dock.locator(".tp-host canvas").waitFor();
    expect(await gateway.getRequests("terminal.open")).toHaveLength(1);
    const terminalTab = page.locator('[data-region-header="side"] .tabstrip-tab.is-live');
    await terminalTab.waitFor();
    expect(await terminalTab.count()).toBe(1);
    expect(await terminalTab.locator(".tabstrip-tab__label").textContent()).toBe("zsh");
    expect(await gateway.getRequests("terminal.attach")).toHaveLength(0);
    await page.keyboard.press("Control+Backquote");
    await terminalTab.waitFor({ state: "hidden" });

    await page.goBack();
    await page.waitForURL(`${suite.server.baseUrl}terminal/native-cli`);
    await terminalPage.locator(".tp-host canvas").waitFor();
    await terminalPage.locator(".tabstrip-tab.is-live").waitFor();
    expect(await terminalPage.locator(".tabstrip-tab").count()).toBe(1);
    await expect.poll(async () => (await gateway.getRequests("terminal.attach")).length).toBe(1);
    expect((await gateway.waitForRequest("terminal.attach")).params).toMatchObject({
      sessionId: "native-cli",
    });
    expect(await gateway.getRequests("terminal.close")).toHaveLength(0);
  });

  it.each(["row", "menu"])("opens a Codex catalog %s in the main terminal route", async (entry) => {
    const page = await openPage(createControlUiE2eContextOptions());
    await page.addInitScript((storageKey) => {
      localStorage.setItem(storageKey, JSON.stringify({ catalogOpenTarget: "terminal" }));
    }, controlUiBundledSettingsStorageKey(suite.server.baseUrl));
    const catalog = cliAgentCatalog(true);
    const gateway = await nativeGateway(
      page,
      {
        ...catalog,
        id: "codex",
        label: "Codex",
        hosts: [
          {
            ...catalog.hosts[0],
            sessions: [
              {
                threadId: "resume-thread",
                name: "Resume the architecture review",
                status: "stored",
                archived: false,
                canContinue: true,
                canOpenTerminal: true,
                canArchive: false,
              },
            ],
          },
        ],
      },
      { terminalEnabled: true },
    );

    await page.goto(`${suite.server.baseUrl}chat`);
    const row = page.locator(
      '[data-catalog-session-key="catalog:codex:gateway%3Alocal:resume-thread"]',
    );
    await row.waitFor();
    if (entry === "row") {
      await row.getByRole("link").click();
    } else {
      await row.click({ button: "right" });
      await page
        .locator("openclaw-catalog-session-menu")
        .getByRole("menuitem", { name: "Open in terminal", exact: true })
        .click();
    }
    await page.waitForURL(
      `${suite.server.baseUrl}terminal?catalog=codex&host=gateway%3Alocal&thread=resume-thread`,
    );
    await page.locator("openclaw-terminal-page .tp-host canvas").waitFor();
    await pollAttribute(row.getByRole("link"), "aria-current").toBe("page");
    expect(await page.locator("openclaw-terminal-panel .tp-header:visible").count()).toBe(1);
    expect((await gateway.waitForRequest("terminal.open")).params).toMatchObject({
      catalog: { catalogId: "codex", hostId: "gateway:local", threadId: "resume-thread" },
    });
  });

  it.each([
    { id: "codex", label: "Codex" },
    { id: "claude", label: "Claude Code" },
  ])(
    "updates $label native destinations automatically without losing the selected machine",
    async ({ id, label }) => {
      const page = await openPage(createControlUiE2eContextOptions());
      const local = {
        hostId: "gateway:local",
        label: `Local ${label}`,
        kind: "gateway",
        connected: true,
        canStartTerminal: true,
        sessions: [],
      };
      const node = {
        ...local,
        hostId: "node:builder",
        label: "Alpine Research Station – North Ridge and Glacier Observatory",
        kind: "node",
      };
      const result = (hosts: (typeof local)[]) => ({
        catalogs: [{ ...cliAgentCatalog(true), id, label, hosts }],
      });
      const gateway = await nativeGateway(page, result([local]).catalogs[0]);

      await page.goto(`${suite.server.baseUrl}new?agent=main&catalog=${id}`);
      await pollLocatorText(page.locator(".new-session-page__runtime")).toContain(label);
      const destination = hostChip(page);
      expect(await destination.count()).toBe(0);
      expect(await page.getByRole("button", { name: "Refresh", exact: true }).count()).toBe(0);
      const message = page.locator(".new-session-page__message");
      await message.fill("Keep this draft on the selected machine");

      await gateway.setMethodResponse("sessions.catalog.list", result([local, node]));
      await gateway.emitGatewayEvent("node.runnerInventory.changed", { nodeId: "builder" });
      await destination.waitFor();
      await destination.click();
      await page.getByRole("button", { name: node.label, exact: true }).click();
      await pollLocatorText(folderChip(page)).toContain("Existing folder");
      await page.setViewportSize({ width: 820, height: 1180 });
      await page.locator(".shell--mobile-nav").waitFor();
      await expectAlignedPlaceRow(page);
      await useRemoteFolder(page, "/workspace/native-project");
      await expectAlignedPlaceRow(page);
      expect(await page.getByRole("button", { name: "Refresh", exact: true }).count()).toBe(0);

      await gateway.setMethodResponse("sessions.catalog.list", result([local]));
      await gateway.emitGatewayEvent("presence", {
        presence: [{ deviceId: "builder", roles: ["node"], reason: "disconnect" }],
      });
      await pollAttribute(destination, "aria-label").toBe(
        "Where: Choose a device for the native CLI",
      );
      await pollAttribute(folderChip(page), "aria-description").toBe("/workspace/native-project");
      await pollAttribute(
        page.getByRole("button", { name: "Start in terminal" }),
        "aria-disabled",
      ).toBe("true");

      await gateway.setOnline(false);
      await waitForControlUiGatewayReconnecting(page);
      await gateway.setMethodResponse("sessions.catalog.list", result([local, node]));
      await gateway.setOnline(true);
      await waitForControlUiGatewayReady(page);
      await pollAttribute(destination, "aria-label").toBe(`Where: ${node.label}`);
      expect(await message.inputValue()).toBe("Keep this draft on the selected machine");
      await pollAttribute(folderChip(page), "aria-description").toBe("/workspace/native-project");
      expect(await gateway.getRequests("sessions.catalog.startTerminal")).toHaveLength(0);

      await gateway.setMethodResponse("sessions.catalog.list", result([]));
      await gateway.emitGatewayEvent("config.changed", {});
      await page
        .getByRole("status")
        .filter({ hasText: "No devices are listed for this CLI." })
        .waitFor();
      expect(await destination.count()).toBe(0);
    },
  );

  it("selects the only native node without borrowing the Gateway workspace", async () => {
    const page = await openPage(createControlUiE2eContextOptions());
    const catalog = cliAgentCatalog(true);
    catalog.hosts = [
      {
        ...catalog.hosts[0]!,
        hostId: "node:builder",
        label: "Build machine",
        kind: "node",
      },
    ];
    await nativeGateway(page, catalog);

    await page.goto(`${suite.server.baseUrl}new?agent=main&catalog=claude`);
    await pollAttribute(hostChip(page), "aria-label").toBe("Where: Build machine");
    await pollLocatorText(folderChip(page)).toContain("Existing folder");
    await page.setViewportSize({ width: 320, height: 700 });
    await page.locator(".shell--mobile-nav").waitFor();
    await useRemoteFolder(page, "/workspace/native-project");
    await pollLocatorText(folderChip(page)).toContain("native-project");
    expect(await page.getByRole("button", { name: "Refresh", exact: true }).count()).toBe(0);
  });
});
