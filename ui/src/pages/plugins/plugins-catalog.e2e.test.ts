import { afterAll, beforeAll, expect, it } from "vitest";
import {
  calendarDiscoveryPlugin,
  calendarPlugin,
  matrixDiscoveryPlugin,
  mobileViewport,
  captureScreenshot,
  describeControlUiE2e,
  inventory,
  readOnlyConnectResponse,
  remoteIconPlugin,
  workboardDisabled,
  server,
  setupPluginPage,
  setupPluginsE2e,
  teardownPluginsE2e,
} from "./plugins.e2e.test-support.ts";

describeControlUiE2e("Control UI installed plugin catalog", () => {
  beforeAll(setupPluginsE2e);
  afterAll(teardownPluginsE2e);

  it.each(["unsupported", "unavailable", "bounded", "rate-limited"] as const)(
    "explains a %s capability window",
    async (scenario) => {
      const local = {
        ...matrixDiscoveryPlugin,
        catalog: {
          ...matrixDiscoveryPlugin.catalog,
          name: "Local Page Reader",
          categories: ["web"],
        },
      };
      const later = {
        ...local,
        id: "ch_published",
        catalog: { ...local.catalog, name: "Published Reader" },
      };
      const resumable = scenario === "bounded" || scenario === "rate-limited";
      const response = resumable
        ? {
            items: [local],
            manualContinuation: true,
            nextCursor: "later",
            capabilityFilterIncomplete: "unavailable",
            ...(scenario === "rate-limited"
              ? {
                  remoteError: "Rate limited (resets in 9s)",
                }
              : {}),
          }
        : { items: [], capabilityFilterIncomplete: scenario };
      const { page, gateway } = await setupPluginPage({
        "plugins.list": inventory([]),
        "plugins.catalog.browse": {
          cases: [
            { match: { cursor: "later" }, response: { items: [later] } },
            { match: { category: "web", capabilities: "web-fetch" }, response },
            { match: { category: "web" }, response: { items: [later] } },
          ],
        },
      });
      await page.goto(server.baseUrl + "plugins?category=web&capabilities=web-fetch");
      await page.getByRole("button", { name: "Filter plugins, 1 active", exact: true }).waitFor();
      const resume = page.getByRole("button", {
        name: scenario === "rate-limited" ? "Try again" : "Show more",
        exact: true,
      });
      if (resumable) {
        await page.getByRole("link", { name: "Local Page Reader", exact: true }).waitFor();
        if (scenario === "rate-limited") {
          await page.getByText(/resets in 9s/).waitFor();
          await page.getByText(/Results may be incomplete/).waitFor();
          expect(await page.getByRole("button", { name: "Retry capability check" }).count()).toBe(
            0,
          );
        }
        if (scenario === "bounded") {
          await page.getByRole("button", { name: "Retry capability check" }).waitFor();
        }
        await resume.waitFor();
      } else {
        await page.getByText(/Results may be incomplete/).waitFor();
        expect(await page.getByText("No plugins found.", { exact: true }).count()).toBe(0);
      }
      await captureScreenshot(page, "review-after-" + scenario + ".png", "content");
      if (resumable) {
        expect(await gateway.getRequests("plugins.catalog.browse")).not.toContainEqual(
          expect.objectContaining({ params: expect.objectContaining({ cursor: "later" }) }),
        );
        await resume.click();
      } else if (scenario === "unsupported") {
        await page.getByRole("button", { name: "Clear filters", exact: true }).click();
      } else {
        await gateway.setMethodResponse("plugins.catalog.browse", { items: [later] });
        await page.getByRole("button", { name: "Retry capability check", exact: true }).click();
      }
      await page.getByRole("link", { name: "Published Reader", exact: true }).waitFor();
      if (resumable) {
        await page.getByRole("button", { name: "Retry capability check" }).waitFor();
        const requests = await gateway.getRequests("plugins.catalog.browse");
        const filters = {
          intent: "all",
          category: "web",
          capabilities: "web-fetch",
          pageSize: 100,
        };
        expect(requests.map((request) => request.params)).toEqual([
          filters,
          { ...filters, cursor: "later" },
        ]);
      } else {
        expect(await page.getByText(/Results may be incomplete/).count()).toBe(0);
      }
    },
  );

  it("shows an installed published-only match for a capability but not ordinary Official browse", async () => {
    const published = {
      ...matrixDiscoveryPlugin,
      catalog: {
        ...matrixDiscoveryPlugin.catalog,
        name: "Page Reader",
        official: true,
        summary: "Fetch the contents of a page by URL.",
        categories: ["web"],
        latestVersion: "2.0.0",
      },
      local: {
        ...matrixDiscoveryPlugin.local,
        pluginId: "page-reader",
        present: true,
        installed: true,
        enabled: true,
        state: "enabled",
        action: "manage",
        publishedOnlyCapabilityMatch: true,
      },
    };
    const { page, gateway } = await setupPluginPage({
      "plugins.list": inventory([]),
      "plugins.catalog.browse": { items: [published] },
    });
    await page.goto(server.baseUrl + "plugins?capabilities=web-fetch");
    await page.getByRole("link", { name: "Page Reader", exact: true }).waitFor();
    await page.getByText("Installed", { exact: true }).last().waitFor();
    await page
      .getByText(
        "Only the published release is verified to match these capabilities, not the installed copy.",
        { exact: true },
      )
      .waitFor();
    expect(
      await page.getByRole("button", { name: "All", exact: true }).getAttribute("aria-pressed"),
    ).toBe("true");
    await captureScreenshot(page, "all-section-after.png", "content");

    const reads = (await gateway.getRequests("plugins.list")).length;
    await page.getByRole("button", { name: "Filter plugins, 1 active", exact: true }).click();
    await page.getByRole("menuitemcheckbox", { name: "Official only", exact: true }).click();
    await page.getByRole("menuitemcheckbox", { name: "Web fetching", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.getByText("Everything here is already installed.", { exact: true }).waitFor();
    expect(new URL(page.url()).search).toBe("?intent=official");
    expect(await page.getByRole("link", { name: "Page Reader", exact: true }).count()).toBe(0);
    await captureScreenshot(page, "official-all-installed.png", "content");
    await page.getByRole("button", { name: "Clear filters", exact: true }).click();
    await page.getByRole("button", { name: "Filter plugins", exact: true }).waitFor();
    expect(new URL(page.url()).search).toBe("");
    expect(await gateway.getRequests("plugins.list")).toHaveLength(reads);
  });

  it("clears a linked capability by keyboard and restores rapid filter changes on Back", async () => {
    const items = [
      ["Page Reader", "Fetch the contents of a web page."],
      ["Site Finder", "Search for pages across the web."],
    ].map(([name, summary], index) => ({
      local: matrixDiscoveryPlugin.local,
      id: "ch_web_" + index,
      catalog: { name, summary, official: true, categories: ["web"], author: "openclaw" },
    }));
    const { page, gateway } = await setupPluginPage({
      "plugins.list": inventory([]),
      "plugins.catalog.browse": {
        cases: [
          {
            match: { category: "web", capabilities: "web-fetch" },
            response: { items: items.slice(0, 1) },
          },
          { match: { category: "web" }, response: { items } },
        ],
      },
    });
    await page.goto(server.baseUrl + "plugins?category=web&capabilities=web-fetch");
    await page.getByRole("link", { name: "Page Reader", exact: true }).waitFor();
    const searchOnly = page.getByRole("link", { name: "Site Finder", exact: true });
    expect(await searchOnly.count()).toBe(0);
    const filtered = page.getByRole("button", { name: "Filter plugins, 1 active", exact: true });
    await filtered.waitFor();
    expect(await page.getByRole("button", { name: "Remove web-fetch" }).count()).toBe(0);
    await captureScreenshot(page, "web-fetch-after.png", "viewport");
    const reads = (await gateway.getRequests("plugins.list")).length;
    expect(reads).toBeGreaterThan(0);

    await filtered.focus();
    await page.keyboard.press("Enter");
    const fetching = page.getByRole("menuitemcheckbox", { name: "Web fetching", exact: true });
    await fetching.waitFor();
    expect(await fetching.getAttribute("aria-checked")).toBe("true");
    const focusedItem = () =>
      page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? null);
    await expect.poll(focusedItem).toBe("Search capabilities");
    await page.keyboard.press("ArrowDown");
    await expect.poll(focusedItem).toBe("Web fetching");
    await captureScreenshot(page, "web-fetch-filter-menu-after.png", "viewport");
    await page.keyboard.press("Enter");
    await searchOnly.waitFor();
    expect(new URL(page.url()).search).toBe("?category=web");
    await expect.poll(() => fetching.getAttribute("aria-checked")).toBe("false");
    await page.keyboard.press("Escape");
    const unfiltered = page.getByRole("button", { name: "Filter plugins", exact: true });
    await unfiltered.waitFor();
    await expect.poll(() => unfiltered.getAttribute("aria-expanded")).toBe("false");
    expect(await unfiltered.evaluate((button) => button === document.activeElement)).toBe(true);
    expect(await gateway.getRequests("plugins.list")).toHaveLength(reads);

    await page.goBack();
    await filtered.waitFor();
    expect(await searchOnly.count()).toBe(0);
    expect(await gateway.getRequests("plugins.list")).toHaveLength(reads);

    await filtered.focus();
    await page.keyboard.press("Enter");
    await fetching.waitFor();
    await page.getByRole("menuitemcheckbox", { name: "Web search", exact: true }).click();
    await page.getByRole("menuitemcheckbox", { name: "Official only", exact: true }).click();
    await page.getByRole("button", { name: "Filter plugins, 3 active", exact: true }).waitFor();
    await expect
      .poll(() => Object.fromEntries(new URL(page.url()).searchParams))
      .toEqual({ category: "web", intent: "official", capabilities: "web-fetch,web-search" });
    await page.goBack();
    await page.getByRole("button", { name: "Filter plugins, 2 active", exact: true }).waitFor();
    await page.getByRole("menuitemcheckbox", { name: "Web search", exact: true }).click();
    await filtered.waitFor();
    expect(Object.fromEntries(new URL(page.url()).searchParams)).toEqual({
      category: "web",
      capabilities: "web-fetch",
    });
    expect(await gateway.getRequests("plugins.list")).toHaveLength(reads);
  });

  it.each([
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ])(
    "shows plugin artwork and opens its catalog page from search at $width px",
    async (viewport) => {
      const { page } = await setupPluginPage(
        {
          "plugins.list": inventory([
            {
              ...remoteIconPlugin,
              id: "matrix",
              name: "Matrix",
              clawhubPackage: "matrix",
              catalogId: "ch_bWF0cml4",
            },
          ]),
        },
        {},
        viewport,
      );
      await page.emulateMedia({ colorScheme: "dark" });
      const gatewayUrl = server.baseUrl.replace(/^http/u, "ws");
      await page.addInitScript((url) => {
        window["__OPENCLAW_NATIVE_CONTROL_AUTH__"] = { gatewayUrl: url };
      }, gatewayUrl);
      let iconAuthorization = "";
      await page.route("**/__openclaw__/plugin-icon/matrix", async (route) => {
        iconAuthorization = route.request().headers().authorization ?? "";
        await route.fulfill({
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="10" fill="#f97316"/></svg>',
          contentType: "image/svg+xml",
        });
      });
      await page.goto(`${server.baseUrl}chat`);
      await page.locator(".agent-chat__composer-combobox textarea:visible").waitFor();
      await page.keyboard.press("ControlOrMeta+K");
      await page.locator(".cmd-palette__input").fill("Matrix");
      const result = page
        .locator('.cmd-palette__item[role="option"]')
        .filter({ hasText: "Matrix" });
      await result.waitFor();
      await expect
        .poll(() => page.locator(".cmd-palette__results").getAttribute("aria-busy"))
        .toBe("false");
      await captureScreenshot(page, `palette-plugin-search-${viewport.width}.png`, "viewport");
      const icon = result.locator(".cmd-palette__plugin-icon img");
      await icon.waitFor();
      await expect
        .poll(() => icon.evaluate((image: HTMLImageElement) => image.naturalWidth))
        .toBeGreaterThan(0);
      expect(iconAuthorization).toBe("Bearer e2e-device-token");
      await captureScreenshot(page, `palette-plugin-${viewport.width}.png`, "viewport");
      await result.click();
      await expect.poll(() => new URL(page.url()).pathname).toBe("/plugins/ch_bWF0cml4");
      await page.getByRole("heading", { level: 1, name: "Matrix", exact: true }).waitFor();
      await captureScreenshot(page, `palette-plugin-detail-${viewport.width}.png`, "viewport");
    },
  );

  it("returns to the same mobile catalog results after inspecting a plugin", async () => {
    const items = Array.from({ length: 16 }, (_, i) => ({
      ...matrixDiscoveryPlugin,
      id: `ch_connector_${i}`,
      catalog: { ...matrixDiscoveryPlugin.catalog, name: `Connector ${i + 1}` },
    }));
    const { page } = await setupPluginPage(
      {
        "plugins.catalog.browse": {
          items: [
            ...items,
            matrixDiscoveryPlugin,
            {
              ...calendarDiscoveryPlugin,
              catalog: { ...calendarDiscoveryPlugin.catalog, official: true },
            },
          ],
        },
      },
      {},
      mobileViewport,
    );
    await page.goto(server.baseUrl + "plugins");
    await page.getByRole("searchbox", { name: "Search plugins" }).fill("connect");
    const results = page.locator(".plugin-catalog-grid--results");
    const first = results.getByRole("link", { name: "Matrix", exact: true });
    const next = results.getByRole("link", { name: "Calendar Plus", exact: true });
    await first.scrollIntoViewIfNeeded();
    await first.click({ position: { x: 12, y: 12 } });
    await page.getByRole("heading", { level: 1, name: "Matrix" }).waitFor();
    await page.locator(".plugins-settings-breadcrumb__parent").click();
    await next.waitFor();
    await expect
      .poll(async () => (await next.boundingBox())!.y)
      .toBeLessThan(mobileViewport.height - 60);
    await next.click({ position: { x: 12, y: 12 } });
    await page.getByRole("heading", { level: 1, name: "Calendar Plus" }).waitFor();
  });

  it.each(["@openclaw/workboard", "CAFÉ"])("opens installed %s by keyboard", async (query) => {
    const { page } = await setupPluginPage({
      "plugins.list": inventory([
        { ...workboardDisabled, description: "Cafe\u0301 workspace" },
        { ...remoteIconPlugin, installed: true, enabled: true, state: "enabled" },
      ]),
    });
    await page.addInitScript(
      ({ gatewayUrl }) => {
        window["__OPENCLAW_NATIVE_CONTROL_AUTH__"] = { gatewayUrl };
      },
      { gatewayUrl: server.baseUrl.replace(/^http/u, "ws") },
    );
    let iconAuthorization = "";
    await page.route("**/__openclaw__/plugin-icon/remote-icon", async (route) => {
      iconAuthorization = route.request().headers().authorization ?? "";
      await route.fulfill({
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><path fill="#f97316" d="M4 3h16v18H4z"/></svg>',
        contentType: "image/svg+xml",
        headers: {
          "content-disposition": 'attachment; filename="plugin-icon.svg"',
          "content-security-policy": "default-src 'none'; sandbox",
        },
        status: 200,
      });
    });
    await page.goto(`${server.baseUrl}settings/plugins`);
    const icon = page.locator('[data-plugin-icon-id="remote-icon"] img');
    await icon.waitFor();
    expect(iconAuthorization).toBe("Bearer e2e-device-token");
    await expect
      .poll(() =>
        icon.evaluate(async (image: HTMLImageElement) => {
          const response = await fetch(image.src);
          return (await response.blob()).type;
        }),
      )
      .toBe("image/png");
    await page.getByRole("searchbox", { name: "Search installed plugins" }).fill(query);
    const row = page.locator('[data-plugin-id="workboard"]');
    await row.waitFor();
    expect(await page.locator(".plugins-settings-row").count()).toBe(1);
    const link = row.getByRole("link");
    expect(await link.getAttribute("href")).toBe("/settings/plugins/workboard");
    await link.focus();
    await page.keyboard.press("Enter");
    await page.getByRole("heading", { level: 1, name: "Workboard", exact: true }).waitFor();
    await expect.poll(() => new URL(page.url()).pathname).toBe("/settings/plugins/workboard");
    await captureScreenshot(page, "scoped-package-settings.png");
  });

  it("keeps installed plugin mutations unavailable to read-only operators", async () => {
    const { page, gateway } = await setupPluginPage({
      connect: readOnlyConnectResponse(),
      "plugins.list": inventory([calendarPlugin]),
    });
    await page.goto(`${server.baseUrl}settings/plugins/calendar-plus#lifecycle`);
    const toggle = page.getByRole("switch", {
      name: "Calendar Plus",
      checked: true,
      exact: true,
    });
    await toggle.waitFor();
    expect(await toggle.getAttribute("aria-disabled")).toBe("true");
    for (const name of ["Uninstall Calendar Plus"]) {
      const action = page.getByRole("button", { name, exact: true });
      await action.waitFor();
      expect(await action.getAttribute("aria-disabled")).toBe("true");
    }
    expect(await gateway.getRequests("plugins.setEnabled")).toHaveLength(0);
    expect(await gateway.getRequests("plugins.reload")).toHaveLength(0);
    expect(await gateway.getRequests("plugins.uninstall")).toHaveLength(0);
  });

  it("shows an inventory failure and retries the authoritative request", async () => {
    const { page, gateway } = await setupPluginPage({
      "plugins.list": {
        __mockError: {
          code: "UNAVAILABLE",
          message: "Plugin inventory unavailable",
          retryable: true,
        },
      },
    });
    await page.goto(`${server.baseUrl}settings/plugins`);
    const error = page.locator(".callout.danger");
    await error.getByText("Plugin inventory unavailable", { exact: true }).waitFor();
    const requests = (await gateway.getRequests("plugins.list")).length;
    await gateway.setMethodResponse("plugins.list", inventory([calendarPlugin]));
    await error.getByRole("button", { name: "Try again" }).click();
    expect((await gateway.waitForRequest("plugins.list", { after: requests })).params).toEqual({});
    await page.locator('[data-plugin-id="calendar-plus"]').waitFor();
    await error.waitFor({ state: "detached" });
  });
});
