import { afterAll, beforeAll, expect, it } from "vitest";
import { pathForPluginCatalogEntry } from "../../app-route-paths.ts";
import {
  calendarDiscoveryPlugin,
  calendarInspection,
  calendarPlugin,
  captureScreenshot,
  changedInstallPolicyWarning,
  configSnapshot,
  describeControlUiE2e,
  enabledWorkboardCapabilities,
  initialInventory,
  installPolicyWarning,
  inventory,
  localCalendarDisabled,
  localOnlyDiscoveryPlugin,
  mobileViewport,
  pluginMethods,
  server,
  setupPluginPage,
  setupPluginsE2e,
  teardownPluginsE2e,
  workboardDisabled,
  workboardEnabled,
} from "./plugins.e2e.test-support.ts";

describeControlUiE2e("Control UI plugin lifecycle", () => {
  beforeAll(setupPluginsE2e);
  afterAll(teardownPluginsE2e);

  it("enables and disables from authoritative state and updates plugin routes without reconnecting", async () => {
    const { page, gateway } = await setupPluginPage();
    await page.goto(`${server.baseUrl}settings/plugins/workboard`);
    await page.getByRole("switch", { name: "Workboard", checked: false, exact: true }).waitFor();
    await gateway.waitForRequest("config.get");
    const connects = (await gateway.getRequests("connect")).length;
    for (const [index, enabled] of [true, false, true].entries()) {
      const plugin = enabled ? workboardEnabled : workboardDisabled;
      const toggle = page.getByRole("switch", { name: "Workboard", exact: true });
      await expect.poll(() => toggle.isChecked()).toBe(!enabled);
      const writes = (await gateway.getRequests("plugins.setEnabled")).length;
      const configReads = (await gateway.getRequests("config.get")).length;
      await gateway.deferNext("plugins.setEnabled");
      await expect.poll(() => toggle.isEnabled()).toBe(true);
      await toggle.click();
      expect(
        (await gateway.waitForRequest("plugins.setEnabled", { after: writes })).params,
      ).toEqual({
        pluginId: "workboard",
        enabled,
      });
      await expect.poll(() => toggle.getAttribute("aria-disabled")).toBe("true");
      await captureScreenshot(page, `lifecycle-${enabled ? "enable" : "disable"}-pending.png`);
      const status = page.locator(".plugin-catalog-detail__enabled").getByRole("status");
      expect(await toggle.isChecked()).toBe(!enabled);
      expect(await status.textContent()).toBe(enabled ? "Enabling" : "Disabling");
      expect(await status.locator(".btn__spinner").isVisible()).toBe(true);
      const snapshot = inventory([plugin], index + 1);
      const descriptors = {
        ...enabledWorkboardCapabilities(),
        generation: index + 1,
        controlUiTabs: enabled ? enabledWorkboardCapabilities().controlUiTabs : [],
      };
      await gateway.setMethodResponse("plugins.list", snapshot);
      await gateway.setMethodResponse("plugins.uiDescriptors", descriptors);
      const reads = (await gateway.getRequests("plugins.uiDescriptors")).length;
      const inventoryReads = (await gateway.getRequests("plugins.list")).length;
      await gateway.emitGatewayEvent("plugins.changed", { generation: index + 1 });
      await gateway.waitForRequest("plugins.uiDescriptors", { after: reads });
      await gateway.waitForRequest("plugins.list", { after: inventoryReads });
      expect(await toggle.getAttribute("aria-disabled")).toBe("true");
      expect(await toggle.isEnabled()).toBe(false);
      expect(await toggle.isChecked()).toBe(!enabled);
      expect(await gateway.getRequests("plugins.setEnabled")).toHaveLength(writes + 1);
      const listReads = (await gateway.getRequests("plugins.list")).length;
      await gateway.deferNext("config.get");
      await gateway.deferNext("plugins.list");
      await gateway.resolveDeferred("plugins.setEnabled", {
        ok: true,
        plugin,
        restartRequired: false,
      });
      expect((await gateway.waitForRequest("config.get", { after: configReads })).params).toEqual(
        {},
      );
      await gateway.setMethodResponse("config.get", configSnapshot(enabled));
      await gateway.resolveDeferred("config.get", configSnapshot(enabled));
      expect((await gateway.waitForRequest("plugins.list", { after: listReads })).params).toEqual(
        {},
      );
      await gateway.setMethodResponse("plugins.list", snapshot);
      await gateway.resolveDeferred("plugins.list", snapshot);
      await expect.poll(() => toggle.isChecked()).toBe(enabled);
      await expect.poll(() => toggle.isEnabled()).toBe(true);
      expect(await status.textContent()).toBe(enabled ? "Enabled" : "Disabled");
      expect(await status.locator(".btn__spinner").count()).toBe(0);
      expect(await page.locator(".plugins-row-message--success").count()).toBe(0);
    }
    await page.locator(".settings-sidebar").getByRole("button", { name: "Back to app" }).click();
    const sidebar = page.locator("openclaw-app-sidebar");
    await sidebar.getByRole("button", { name: "Pages", exact: true }).click();
    const workboardRoute = sidebar.locator(
      '.sidebar-pages [data-sidebar-entry="plugin:workboard/workboard"] > .nav-item',
    );
    await workboardRoute.waitFor();
    expect(await workboardRoute.getAttribute("href")).toBe("/workboard");
    expect(
      await sidebar
        .locator('.sidebar-rail [data-sidebar-entry="plugin:workboard/workboard"]')
        .count(),
    ).toBe(0);
    expect(await gateway.getRequests("plugins.setEnabled")).toHaveLength(3);
    expect(await gateway.getRequests("connect")).toHaveLength(connects);
    expect(await gateway.getRequests("gateway.restart.request")).toHaveLength(0);
  });

  it.each([
    { name: "desktop", viewport: undefined },
    { name: "mobile", viewport: mobileViewport },
  ])(
    "offers Sign in instead of the Enabled switch until the account connects on $name",
    async ({ name, viewport }) => {
      const installedCalendar = { ...calendarPlugin, catalogId: calendarDiscoveryPlugin.id };
      const inspection = (state: "requires-authorization" | "authorized") => ({
        ...calendarInspection,
        plugin: installedCalendar,
        mcpAuth: [{ serverName: "calendar-plus", state }],
      });
      const { page, gateway } = await setupPluginPage(
        { "mcp.authLogin": { done: true, status: "done" } },
        { featureMethods: [...pluginMethods, "mcp.authLogin"] },
        viewport,
      );
      await page.goto(`${server.baseUrl}plugins/${calendarDiscoveryPlugin.id}`);
      await gateway.deferNext("plugins.install");
      await page.getByRole("button", { name: "Install", exact: true }).click();
      await gateway.waitForRequest("plugins.install");
      await gateway.setMethodResponse(
        "plugins.list",
        inventory([...initialInventory.plugins, installedCalendar]),
      );
      await gateway.setMethodResponse("plugins.inspect", inspection("requires-authorization"));
      await gateway.resolveDeferred("plugins.install", {
        ok: true,
        plugin: installedCalendar,
        restartRequired: false,
      });
      const actions = page.locator(".plugin-catalog-detail__actions");
      const signIn = actions.getByRole("button", { name: "Sign in to calendar-plus", exact: true });
      const enabled = page.getByRole("switch", { name: "Calendar Plus", exact: true });
      await signIn.waitFor();
      await captureScreenshot(page, `sign-in-required-${name}.png`);
      expect(await enabled.count()).toBe(0);
      expect(await actions.locator(".plugin-catalog-detail__enabled").count()).toBe(0);
      await gateway.setMethodResponse("plugins.inspect", inspection("authorized"));
      await signIn.click();
      await gateway.waitForRequest("mcp.authLogin");
      await enabled.waitFor();
      expect(await enabled.isChecked()).toBe(true);
      expect(await signIn.count()).toBe(0);
      expect(await actions.locator(".plugin-catalog-detail__enabled").textContent()).toContain(
        "Enabled",
      );
      await captureScreenshot(page, `signed-in-${name}.png`);
    },
  );

  it.each([
    { withWarnings: false, inspection: "before" },
    { withWarnings: true, inspection: "during" },
  ])("retains uninstall feedback through $inspection inspection", async (scenario) => {
    const { withWarnings, inspection } = scenario;
    const installedCalendar = { ...calendarPlugin, catalogId: calendarDiscoveryPlugin.id };
    const { page, gateway } = await setupPluginPage();
    await page.goto(`${server.baseUrl}plugins/${calendarDiscoveryPlugin.id}`);
    const connects = (await gateway.getRequests("connect")).length;
    await gateway.deferNext("plugins.install");
    await page.getByRole("button", { name: "Install", exact: true }).click();
    expect(await page.locator("openclaw-modal-dialog").count()).toBe(0);
    expect((await gateway.waitForRequest("plugins.install")).params).toEqual({
      source: "clawhub",
      packageName: "calendar-plus",
    });
    expect(await page.locator("[data-plugin-consent]").count()).toBe(0);
    await gateway.setMethodResponse(
      "plugins.list",
      inventory([...initialInventory.plugins, installedCalendar]),
    );
    await gateway.resolveDeferred("plugins.install", {
      ok: true,
      plugin: installedCalendar,
      restartRequired: false,
    });
    await page.getByRole("switch", { name: "Calendar Plus", checked: true, exact: true }).waitFor();
    expect(await page.getByText("Installed Calendar Plus.", { exact: true }).count()).toBe(0);
    expect(await gateway.getRequests("plugins.install")).toHaveLength(1);
    expect(await page.locator("[data-plugin-consent]").count()).toBe(0);
    await captureScreenshot(page, "direct-install-desktop.png");
    expect(await gateway.getRequests("connect")).toHaveLength(connects);
    expect(await gateway.getRequests("gateway.restart.request")).toHaveLength(0);
    await expect
      .poll(() => new URL(page.url()).pathname)
      .toBe(`/plugins/${calendarDiscoveryPlugin.id}`);
    await page.getByRole("switch", { name: "Calendar Plus", checked: true, exact: true }).waitFor();
    await page
      .locator(".plugin-catalog-detail__actions")
      .getByRole("link", { name: "Settings", exact: true })
      .click();
    await page
      .getByRole("main")
      .getByRole("searchbox", { name: "Search settings", exact: true })
      .waitFor();
    // Settings open in Settings; going back returns to the catalog detail.
    expect(new URL(page.url())).toMatchObject({
      pathname: "/settings/plugins/calendar-plus",
      search: "?view=settings&from=plugins",
    });
    await page.goBack();
    await expect
      .poll(() => new URL(page.url()).pathname)
      .toBe(`/plugins/${calendarDiscoveryPlugin.id}`);
    await page.getByRole("switch", { name: "Calendar Plus", checked: true, exact: true }).waitFor();
    await gateway.setMethodResponse("plugins.uiDescriptors", {
      ...enabledWorkboardCapabilities(),
      generation: 17,
      controlUiTabs: [],
    });
    const removalErrors = await page.evaluateHandle(() => {
      const errors = new Set<string>();
      const observer = new MutationObserver(() => {
        for (const alert of document.querySelectorAll(".plugin-catalog-detail .callout.danger")) {
          errors.add(alert.textContent?.trim() ?? "");
        }
      });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
      return { errors, observer };
    });
    await gateway.deferNext("plugins.uninstall");
    await page.getByRole("button", { name: "Uninstall Calendar Plus", exact: true }).click();
    await page.locator("openclaw-modal-dialog").waitFor();
    if (inspection === "before") {
      // Let confirmation inspect first; hold the background read that overlaps removal.
      const inspectionReads = (await gateway.getRequests("plugins.inspect")).length;
      await gateway.deferNext("plugins.inspect");
      await gateway.emitGatewayEvent("plugins.changed", { generation: 17 });
      await gateway.waitForRequest("plugins.inspect", { after: inspectionReads });
    }
    await page
      .locator("openclaw-modal-dialog")
      .getByRole("button", { name: "Remove", exact: true })
      .click();
    expect((await gateway.waitForRequest("plugins.uninstall")).params).toEqual({
      pluginId: "calendar-plus",
    });
    const warnings = [
      "Template planner depends on calendar-plus. Update its plugin selection.",
      "Removed all plugin entries owned by the calendar-plus package.",
    ] as const;
    const refreshError = "Configuration reload failed after removal.";
    const removing = page.getByRole("button", { name: "Uninstall Calendar Plus", exact: true });
    await expect.poll(() => removing.getAttribute("aria-busy")).toBe("true");
    expect(await removing.locator(".btn__spinner").count()).toBe(1);
    await captureScreenshot(page, "lifecycle-uninstall-pending.png");
    const missingPlugin = {
      code: "INVALID_REQUEST",
      message: "Plugin 'calendar-plus' not found",
    };
    if (inspection === "before") {
      await gateway.rejectDeferred("plugins.inspect", missingPlugin);
    } else {
      const listReads = (await gateway.getRequests("plugins.list")).length;
      await gateway.setMethodResponse("plugins.inspect", { __mockError: missingPlugin });
      await gateway.emitGatewayEvent("plugins.changed", { generation: 17 });
      await gateway.waitForRequest("plugins.list", { after: listReads });
    }
    await captureScreenshot(page, `lifecycle-uninstall-inspection-${inspection}.png`);
    // Keep reloads unavailable until feedback is checked, including any successor read.
    await gateway.setMethodResponse(
      "config.get",
      withWarnings
        ? { __mockError: { code: "UNAVAILABLE", message: refreshError } }
        : configSnapshot(false),
    );
    await gateway.setMethodResponse("plugins.list", initialInventory);
    await gateway.resolveDeferred("plugins.uninstall", {
      ok: true,
      pluginId: "calendar-plus",
      removed: ["config entry", "install record"],
      warnings: withWarnings ? warnings : [],
    });
    await page.getByRole("button", { name: "Install", exact: true }).waitFor();
    expect(
      await removalErrors.evaluate(({ errors, observer }) => {
        observer.disconnect();
        return [...errors];
      }),
    ).toEqual([]);
    await removalErrors.dispose();
    await gateway.setMethodResponse("plugins.inspect", {
      ...calendarInspection,
      plugin: installedCalendar,
    });
    await captureScreenshot(page, `uninstall-${withWarnings ? "warnings" : "quiet"}.png`);
    const notice = page.locator(".plugins-row-message");
    if (withWarnings) {
      await expect
        .poll(() => notice.allTextContents())
        .toEqual([expect.stringContaining(warnings[0])]);
      expect(await notice.textContent()).toContain(warnings[1]);
      expect(await notice.textContent()).toContain(refreshError);
      expect(await notice.getAttribute("class")).toContain("plugins-row-message--warning");
    } else {
      expect(await notice.count()).toBe(0);
    }
    expect(await page.getByText("Removed Calendar Plus.", { exact: true }).count()).toBe(0);
    expect(await page.locator(".plugins-row-message--success").count()).toBe(0);
    await expect
      .poll(() => new URL(page.url()).pathname)
      .toBe(`/plugins/${calendarDiscoveryPlugin.id}`);
    await gateway.setMethodResponse("config.get", configSnapshot(false));
    await gateway.deferNext("plugins.install");
    await page.getByRole("button", { name: "Install", exact: true }).click();
    expect((await gateway.waitForRequest("plugins.install", { after: 1 })).params).toEqual({
      source: "clawhub",
      packageName: "calendar-plus",
    });
    expect(await notice.count()).toBe(0);
    await gateway.setMethodResponse(
      "plugins.list",
      inventory([...initialInventory.plugins, installedCalendar]),
    );
    await gateway.resolveDeferred("plugins.install", {
      ok: true,
      plugin: installedCalendar,
      restartRequired: false,
    });
    await page.getByRole("switch", { name: "Calendar Plus", checked: true, exact: true }).waitFor();
    expect(await page.getByText("Installed Calendar Plus.", { exact: true }).count()).toBe(0);
    expect(await gateway.getRequests("plugins.install")).toHaveLength(2);
    expect(await gateway.getRequests("connect")).toHaveLength(connects);
    expect(await gateway.getRequests("gateway.restart.request")).toHaveLength(0);
  });

  it.each([
    { width: 1728, height: 913 },
    { width: 390, height: 844 },
  ])(
    "retains known catalog content while installed inspection is pending at $width",
    async (viewport) => {
      const plugin = { ...calendarPlugin, catalogId: calendarDiscoveryPlugin.id };
      const catalog = {
        plugin: {
          ...calendarDiscoveryPlugin,
          catalog: {
            ...calendarDiscoveryPlugin.catalog,
            imageUrl: "https://icons.example/calendar.svg",
          },
        },
        detail: {
          origin: "clawhub",
          packageName: "calendar-plus",
          topics: [],
          configuration: [],
          mcpServers: [],
          skills: [],
          versions: [],
          readme: "# Calendar workflows\n\nPlan your week with the shared calendar.",
        },
      };
      const { page, gateway } = await setupPluginPage(
        { "plugins.catalog.get": catalog },
        { heldMethods: ["plugins.inspect"] },
        viewport,
      );
      await page.route("**/__openclaw__/catalog-icon/**", async (route) => {
        await route.fulfill({
          contentType: "image/svg+xml",
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><path fill="#f97316" d="M4 3h16v18H4z"/></svg>',
        });
      });
      await page.goto(`${server.baseUrl}plugins/${plugin.catalogId}`);
      const readme = page.getByRole("heading", { name: "Calendar workflows", exact: true });
      await readme.waitFor();
      const heroIcon = page.locator(".plugin-catalog-detail__hero img");
      await heroIcon.waitFor();
      const iconUrl = await heroIcon.getAttribute("src");
      await captureScreenshot(
        page,
        `retained-catalog-${viewport.width}-before-install.png`,
        "viewport",
      );
      await gateway.deferNext("plugins.install");
      await page.getByRole("button", { name: "Install", exact: true }).click();
      await gateway.waitForRequest("plugins.install");
      await gateway.setMethodResponse(
        "plugins.list",
        inventory([...initialInventory.plugins, plugin]),
      );
      await gateway.resolveDeferred("plugins.install", {
        ok: true,
        plugin,
        restartRequired: false,
      });
      await gateway.waitForRequest("plugins.inspect");
      await page
        .getByRole("switch", { name: "Calendar Plus", checked: true, exact: true })
        .waitFor();
      await captureScreenshot(
        page,
        `retained-catalog-${viewport.width}-inspection-pending.png`,
        "viewport",
      );
      expect(await readme.count()).toBe(1);
      expect(await heroIcon.getAttribute("src")).toBe(iconUrl);
      await gateway.resolveDeferred("plugins.inspect", {
        ...calendarInspection,
        plugin,
        overview: { readme: "# Updated calendar workflows" },
      });
      await page
        .getByRole("heading", { name: "Updated calendar workflows", exact: true })
        .waitFor();
      expect(await readme.count()).toBe(0);
    },
  );

  it.each([
    { surface: "hub", catalogBacked: true },
    { surface: "settings", catalogBacked: true },
    { surface: "settings", catalogBacked: false },
  ])(
    "keeps keyboard focus after canceling and confirming removal from $surface (ClawHub: $catalogBacked)",
    async ({ surface, catalogBacked }) => {
      const installedCalendar = catalogBacked
        ? {
            ...calendarPlugin,
            catalogId: calendarDiscoveryPlugin.id,
            clawhubPackage: calendarPlugin.packageName,
          }
        : {
            ...localCalendarDisabled,
            catalogId: localOnlyDiscoveryPlugin.id,
            origin: "global" as const,
            removable: true,
          };
      const { page, gateway } = await setupPluginPage({
        "plugins.list": inventory([...initialInventory.plugins, installedCalendar]),
      });
      const hasFocus = (locator: ReturnType<typeof page.locator>) =>
        locator.evaluate((element) => element === document.activeElement);
      const catalogPath = pathForPluginCatalogEntry(calendarDiscoveryPlugin.id);
      await page.goto(
        new URL(
          surface === "hub" ? catalogPath : `/settings/plugins/${installedCalendar.id}`,
          server.baseUrl,
        ).href,
      );
      const trigger = page.getByRole("button", {
        name: `Uninstall ${installedCalendar.name}`,
        exact: true,
      });
      const dialog = page.locator("openclaw-modal-dialog");
      await trigger.focus();
      await page.keyboard.press("Enter");
      const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
      await expect.poll(() => hasFocus(cancel)).toBe(true);
      await page.keyboard.press("Enter");
      await expect.poll(() => hasFocus(trigger)).toBe(true);
      expect(await gateway.getRequests("plugins.uninstall")).toHaveLength(0);

      await gateway.deferNext("plugins.uninstall");
      await page.keyboard.press("Enter");
      const remove = dialog.getByRole("button", { name: "Remove", exact: true });
      await remove.focus();
      await page.keyboard.press("Enter");
      expect((await gateway.waitForRequest("plugins.uninstall")).params).toEqual({
        pluginId: installedCalendar.id,
      });
      await gateway.setMethodResponse("plugins.list", initialInventory);
      await gateway.setMethodResponse("config.get", configSnapshot(false));
      const warning = `Template planner still references ${installedCalendar.id}.`;
      await gateway.resolveDeferred("plugins.uninstall", {
        ok: true,
        pluginId: installedCalendar.id,
        removed: ["config entry", "install record"],
        warnings: [warning],
      });
      const title = page.getByRole("heading", {
        level: 1,
        name: catalogBacked ? installedCalendar.name : "Plugins",
        exact: true,
      });
      await expect.poll(() => hasFocus(title)).toBe(true);
      expect(await trigger.count()).toBe(0);
      expect(new URL(page.url()).pathname).toBe(catalogBacked ? catalogPath : "/settings/plugins");
      await page
        .locator(".plugins-row-message--warning")
        .getByText(warning, { exact: true })
        .waitFor();
      expect(await gateway.getRequests("plugins.uninstall")).toHaveLength(1);
    },
  );

  it("does not leave page-level focus on the plugin panel after a pointer removal", async () => {
    const installedCalendar = { ...calendarPlugin, catalogId: calendarDiscoveryPlugin.id };
    const { page, gateway } = await setupPluginPage({
      "plugins.list": inventory([...initialInventory.plugins, installedCalendar]),
    });
    // macOS WebKit does not focus buttons on click; mousedown focuses the nearest
    // focusable ancestor instead, which the confirm dialog later restores.
    await page.addInitScript(() => {
      document.addEventListener(
        "mousedown",
        (event) => {
          const path = event.composedPath();
          const button = path.findIndex((node) => node instanceof HTMLButtonElement);
          if (button < 0) {
            return;
          }
          event.preventDefault();
          const ancestor = path
            .slice(button + 1)
            .find((node) => node instanceof HTMLElement && node.hasAttribute("tabindex"));
          if (ancestor instanceof HTMLElement) {
            ancestor.focus();
          }
        },
        true,
      );
    });
    await page.goto(`${server.baseUrl}plugins/${calendarDiscoveryPlugin.id}`);
    const trigger = page.getByRole("button", { name: "Uninstall Calendar Plus", exact: true });
    await gateway.deferNext("plugins.uninstall");
    await trigger.click();
    await page
      .locator("openclaw-modal-dialog")
      .getByRole("button", { name: "Remove", exact: true })
      .click();
    await gateway.waitForRequest("plugins.uninstall");
    await expect.poll(() => trigger.getAttribute("aria-busy")).toBe("true");
    // The shell's programmatic focus anchor never paints a ring; the page panel would.
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.id))
      .toBe("control-ui-main");
  });

  it("retires failed install progress after saved installation, failed enable, and uninstall", async () => {
    const { page, gateway } = await setupPluginPage();
    await page.goto(`${server.baseUrl}plugins/${calendarDiscoveryPlugin.id}`);
    const connects = (await gateway.getRequests("connect")).length;
    await gateway.deferNext("plugins.install");
    await page.getByRole("button", { name: "Install", exact: true }).click();
    await gateway.waitForRequest("plugins.install");
    const listReads = (await gateway.getRequests("plugins.list")).length;
    const configReads = (await gateway.getRequests("config.get")).length;
    const failedPlugin = {
      ...calendarPlugin,
      catalogId: calendarDiscoveryPlugin.id,
      enabled: false,
      state: "error" as const,
      error: "Calendar service failed to start",
    };
    await gateway.setMethodResponse(
      "plugins.list",
      inventory([...initialInventory.plugins, failedPlugin]),
    );
    await gateway.setMethodResponse("plugins.inspect", {
      ...calendarInspection,
      plugin: failedPlugin,
    });
    const sourceConfig = {
      plugins: {
        entries: { workboard: { enabled: false }, "calendar-plus": { enabled: false } },
      },
    };
    await gateway.setMethodResponse("config.get", {
      ...configSnapshot(false),
      config: sourceConfig,
      sourceConfig,
      resolved: sourceConfig,
      raw: JSON.stringify(sourceConfig),
      hash: "saved-calendar-install",
    });
    await gateway.rejectDeferred("plugins.install", {
      code: "UNAVAILABLE",
      message: "Calendar service failed to start",
      details: {
        persistence: { operation: "install", pluginId: "calendar-plus" },
        runtime: {
          operationId: "calendar-install",
          generation: 1,
          pluginIds: ["calendar-plus"],
          phase: "activate",
          committed: false,
        },
      },
    });
    await gateway.waitForRequest("config.get", { after: configReads });
    await gateway.waitForRequest("plugins.list", { after: listReads });
    const failure = page.locator('.plugins-row-message[role="alert"]');
    await failure.getByText(/Installation of calendar-plus was saved/).waitFor();
    expect(await failure.textContent()).toContain("Gateway has not applied it");
    expect(await failure.textContent()).toContain("Calendar service failed to start");
    expect(await failure.textContent()).toContain("Runtime phase: activate.");
    expect(await page.getByRole("button", { name: "Install", exact: true }).count()).toBe(0);
    await captureScreenshot(page, "saved-install-runtime-failure.png");
    await gateway.deferNext("plugins.setEnabled");
    await page.getByRole("switch", { name: "Calendar Plus", checked: false, exact: true }).click();
    await gateway.waitForRequest("plugins.setEnabled");
    await gateway.rejectDeferred("plugins.setEnabled", {
      code: "UNAVAILABLE",
      message: "Calendar enable failed",
    });
    await failure.getByText("Calendar enable failed", { exact: true }).waitFor();
    await gateway.deferNext("plugins.uninstall");
    await page.getByRole("button", { name: "Uninstall Calendar Plus", exact: true }).click();
    await page
      .locator("openclaw-modal-dialog")
      .getByRole("button", { name: "Remove", exact: true })
      .click();
    await gateway.waitForRequest("plugins.uninstall");
    await gateway.setMethodResponse("plugins.list", initialInventory);
    await gateway.resolveDeferred("plugins.uninstall");
    const install = page.getByRole("button", { name: "Install", exact: true });
    await expect.poll(() => install.count()).toBe(1);
    await captureScreenshot(page, "failed-install-removed.png");
    await gateway.deferNext("plugins.install");
    await install.click();
    expect((await gateway.waitForRequest("plugins.install", { after: 1 })).params).toEqual({
      source: "clawhub",
      packageName: "calendar-plus",
    });
    const reinstalled = { ...calendarPlugin, catalogId: calendarDiscoveryPlugin.id };
    await gateway.setMethodResponse(
      "plugins.list",
      inventory([...initialInventory.plugins, reinstalled]),
    );
    await gateway.setMethodResponse("plugins.inspect", {
      ...calendarInspection,
      plugin: reinstalled,
    });
    await gateway.resolveDeferred("plugins.install", {
      ok: true,
      plugin: reinstalled,
      restartRequired: false,
    });
    await page.getByRole("switch", { name: "Calendar Plus", checked: true, exact: true }).waitFor();
    expect(await gateway.getRequests("plugins.install")).toHaveLength(2);
    expect(await gateway.getRequests("plugins.reload")).toHaveLength(0);
    expect(await gateway.getRequests("connect")).toHaveLength(connects);
    expect(await gateway.getRequests("gateway.restart.request")).toHaveLength(0);
  });

  it("keeps server policy findings visible until each warning is explicitly acknowledged", async () => {
    const { page, gateway } = await setupPluginPage();
    await page.goto(`${server.baseUrl}plugins/${calendarDiscoveryPlugin.id}`);
    await gateway.deferNext("plugins.install");
    await page.getByRole("button", { name: "Install", exact: true }).click();
    expect((await gateway.waitForRequest("plugins.install")).params).toEqual({
      source: "clawhub",
      packageName: "calendar-plus",
    });
    await gateway.rejectDeferred("plugins.install", {
      code: "INVALID_REQUEST",
      message: "raw terminal install-policy output",
      details: { ...installPolicyWarning, targetName: "calendar-plus" },
    });
    const warning = page.locator('.plugins-row-message[role="alert"]');
    await warning.getByText("Semgrep found a risky command.", { exact: true }).waitFor();
    expect(await warning.textContent()).toContain(
      "approves every install-policy warning encountered during this install",
    );
    expect(await warning.textContent()).not.toContain("raw terminal");
    await page.setViewportSize(mobileViewport);
    await captureScreenshot(page, "policy-review-mobile.png");
    for (const attempt of [1, 2]) {
      await gateway.deferNext("plugins.install");
      await warning.getByRole("button", { name: "Continue installation", exact: true }).click();
      expect((await gateway.waitForRequest("plugins.install", { after: attempt })).params).toEqual({
        source: "clawhub",
        packageName: "calendar-plus",
        acknowledgeInstallPolicyWarning: true,
      });
      expect(
        await warning
          .getByRole("button", { name: "Continue installation", exact: true })
          .isDisabled(),
      ).toBe(true);
      if (attempt === 1) {
        await gateway.rejectDeferred("plugins.install", {
          code: "INVALID_REQUEST",
          message: "raw dependency policy output",
          details: { ...changedInstallPolicyWarning, targetName: "calendar-plus" },
        });
        await warning.getByText("Critical", { exact: true }).waitFor();
        expect(await warning.textContent()).toContain(
          "The freshly checked warning changed and requires review.",
        );
        expect(await warning.textContent()).not.toContain("raw dependency");
      } else {
        const installed = { ...calendarPlugin, catalogId: calendarDiscoveryPlugin.id };
        await gateway.setMethodResponse(
          "plugins.list",
          inventory([...initialInventory.plugins, installed]),
        );
        await gateway.resolveDeferred("plugins.install", {
          ok: true,
          plugin: installed,
          restartRequired: false,
        });
      }
    }
    await page.getByRole("switch", { name: "Calendar Plus", checked: true, exact: true }).waitFor();
    expect(await warning.count()).toBe(0);
    expect(await gateway.getRequests("plugins.install")).toHaveLength(3);
    expect(await gateway.getRequests("gateway.restart.request")).toHaveLength(0);
  });
});
