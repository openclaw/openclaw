import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { emptyPairingSnapshot } from "../pages/channels/pairing.test-support.ts";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
  startControlUiE2eServer,
  waitForControlUiRoute,
} from "../test-helpers/control-ui-e2e.ts";
import { sessionsUsageResponse } from "../test-helpers/sessions-usage-response.ts";
import { agentRoster as createAgentRoster } from "./agent-roster.test-support.ts";
import {
  configSnapshot,
  pageRunner,
  settingsPageOptions,
} from "./config-composer-fixtures.test-support.ts";
import {
  createControlUiE2eSuite,
  holdModuleResponse,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI settings loading skeletons mocked Gateway E2E",
  startServer: () => startControlUiE2eServer(undefined, { source: true }),
  startServerBeforeBrowser: true,
});

async function expectLoadingState(target: import("playwright").Locator): Promise<void> {
  await target.waitFor({ state: "visible" });
  const skeletons = target.locator(".settings-loading-skeleton");
  await expect.poll(() => skeletons.count()).toBeGreaterThan(0);
  expect(
    await target
      .getByText(/Loading/)
      .filter({ visible: true })
      .count(),
  ).toBe(0);
}

const runPage = pageRunner(suite, settingsPageOptions);
const withPage = (run: (page: import("playwright").Page) => Promise<void>) =>
  runPage(({ page }) => run(page));

suite.define(() => {
  it("does not diagnose desktop sharing before the environment catalog answers", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, locale: "en-US" },
      async ({ page }) => {
        const environment = { id: "node:studio", type: "node", status: "available", desktop: true };
        const gateway = await installMockGateway(page, {
          featureMethods: [
            ...defaultControlUiFeatureMethods,
            "environments.list",
            "desktop.observe",
          ],
          heldMethods: ["environments.list"],
          methodResponses: {
            "node.list": {
              nodes: [
                {
                  nodeId: "studio",
                  displayName: "Studio",
                  paired: true,
                  connected: true,
                  platform: "darwin",
                  commands: ["desktop.stream"],
                },
              ],
            },
            "device.pair.list": { pending: [], paired: [] },
            "system-presence": [],
            "environments.list": { environments: [environment] },
          },
        });
        await page.goto(suite.server.baseUrl + "settings/devices");
        await gateway.waitForRequest("environments.list");
        const row = page.locator(".device-entry", { hasText: "Studio" });
        await row.locator(":scope > summary").click();
        const hint = row.getByText(/Desktop sharing starts enabled/);
        const prematureHints = await hint.count();
        const artifacts =
          process.env.OPENCLAW_CAPTURE_UI_PROOF === "1"
            ? createControlUiE2eArtifactDir("defensive-desktop")
            : undefined;
        const capture = async (name: string) => {
          if (!artifacts) {
            return;
          }
          const frame = await takeControlUiScreenshotFrame(
            page,
            row,
            [row.locator(":scope > summary")],
            {
              animations: "disabled",
              scrollTo: row,
              elements: [row],
            },
          );
          await writeFile(path.join(artifacts, name + ".png"), frame.png);
        };
        await capture("pending");
        await gateway.resolveDeferred("environments.list", { environments: [environment] });
        await row.getByRole("button", { name: "Open desktop", exact: true }).waitFor();
        expect(await hint.count()).toBe(0);
        await capture("available");
        const reads = await gateway.deferNext("environments.list");
        await gateway.emitGatewayEvent("node.runnerInventory.changed", {});
        await gateway.waitForRequest("environments.list", { after: reads });
        await gateway.resolveDeferred("environments.list", {
          environments: [{ ...environment, desktop: false }],
        });
        await hint.waitFor();
        await capture("disabled");
        expect(await row.getByRole("button", { name: "Open desktop", exact: true }).count()).toBe(
          0,
        );
        expect(
          prematureHints,
          "A pending catalog is not evidence that desktop sharing needs repair",
        ).toBe(0);
      },
    );
  });
  it.each([
    ["approvals", "Recent exec, plugin, and system-agent approvals."],
    [
      "labs",
      "Labs contains experimental capabilities that may change, break, or disappear between releases.",
    ],
  ])("renders the %s subtitle before the lazy sidebar", async (id, subtitle) => {
    await suite.withPage(
      { viewport: { width: 820, height: 1000 }, locale: "en-US" },
      async ({ page }) => {
        const sidebar = await holdModuleResponse(
          page,
          new RegExp("/src/components/settings-sidebar-shell[.]tsx"),
        );
        await installMockGateway(page);
        try {
          await page.goto(`${suite.server.baseUrl}settings/${id}`);
          await sidebar.request;
          const header = page.locator(`openclaw-${id}-page .content-header`);
          await header.locator(".page-title").waitFor();
          await header.locator(".page-subtitle").waitFor();
          expect(await header.locator(".page-subtitle").textContent()).toBe(
            `${subtitle} Learn more`,
          );
          expect(sidebar.requests()).toBe(1);
        } finally {
          sidebar.release();
        }
      },
    );
  });

  it("renders the Models initial load as a skeleton", async () => {
    await withPage(async (page) => {
      const gateway = await installMockGateway(page, {
        methodResponses: {
          "agents.list": createAgentRoster({ main: "Main", reviewer: "Reviewer" }, "main", "agent"),
          "config.get": configSnapshot({}, "settings-loading-models"),
          "models.list": { models: [] },
          "models.authStatus": { providers: [], ts: Date.now() },
          "sessions.usage": sessionsUsageResponse(),
          "usage.status": { providers: [] },
        },
      });
      await page.goto(`${suite.server.baseUrl}settings/model-providers`);
      await waitForControlUiRoute(page, {
        pathname: "/settings/model-providers",
        routeId: "model-providers",
      });
      await gateway.waitForRequest("models.authStatus");
      await page.locator("[data-models-add-provider]").waitFor();
      const authStatusRequestCount = (await gateway.getRequests("models.authStatus")).length;
      await gateway.deferNext("models.authStatus");
      await gateway.deferNext("models.authStatus");
      await gateway.deferNext("models.authStatus");
      const agentPicker = page.locator(".settings-sidebar__agent openclaw-agent-select");
      await agentPicker.locator(".agent-select__trigger").click();
      await agentPicker.getByRole("option", { name: "Reviewer", exact: true }).click();
      await expect
        .poll(async () => (await agentPicker.locator(".agent-select__label").textContent())?.trim())
        .toBe("Reviewer");
      await gateway.waitForRequest("models.authStatus", { after: authStatusRequestCount });
      await expectLoadingState(page.locator(".settings-page").first());
    });
  });

  it.each(["config.get", "config.schema"])(
    "keeps MCP loading inside its sections while %s is pending",
    async (method) => {
      await withPage(async (page) => {
        const gateway = await installMockGateway(page, { heldMethods: [method] });
        await page.goto(suite.server.baseUrl + "settings/mcp");
        await waitForControlUiRoute(page, { pathname: "/settings/mcp", routeId: "mcp" });
        await gateway.waitForRequest(method);
        if (method === "config.get") {
          await expectLoadingState(page.locator(".mcp-server-list"));
        }
        await expectLoadingState(page.locator("#config-section-panel"));
        await gateway.resolveDeferred(method);
        await expect
          .poll(() => page.locator("#config-section-panel .settings-loading-skeleton").count())
          .toBe(0);
        expect(await page.locator(".mcp-server-list").isVisible()).toBe(true);
      });
    },
  );

  it("renders the Plugins catalog load as a skeleton", async () => {
    await withPage(async (page) => {
      const gateway = await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, "plugins.list"],
        heldMethods: ["plugins.list"],
      });
      await page.goto(`${suite.server.baseUrl}settings/plugins`);
      await gateway.waitForRequest("plugins.list");
      await expectLoadingState(page.locator("#plugin-settings-panel"));
    });
  });

  it("renders the advanced Plugins config load as a skeleton", async () => {
    await withPage(async (page) => {
      await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, "plugins.list"],
        heldMethods: ["config.get"],
        methodResponses: {
          "plugins.list": {
            diagnostics: [],
            mutationAllowed: true,
            plugins: [],
          },
        },
      });
      await page.goto(`${suite.server.baseUrl}settings/plugins?tab=advanced`);
      await waitForControlUiRoute(page, {
        pathname: "/settings/plugins",
        routeId: "plugin-settings",
        search: "?tab=advanced",
      });
      await expectLoadingState(page.locator("#plugin-settings-advanced .settings-section"));
    });
  });

  it("renders the Profile identity load as a skeleton", async () => {
    await withPage(async (page) => {
      const profileId = "11111111-1111-4111-8111-111111111111";
      const gateway = await installMockGateway(page, {
        heldMethods: ["users.self"],
        presenceUsers: [
          {
            self: true,
            id: profileId,
            name: "Test Person",
            email: "test@example.com",
          },
        ],
      });
      await page.goto(`${suite.server.baseUrl}settings/profile`);
      await waitForControlUiRoute(page, { pathname: "/settings/profile", routeId: "profile" });
      await gateway.waitForRequest("users.self");
      await expectLoadingState(page.locator("#settings-profile-identity"));
    });
  });

  it("renders both Agent Tools data loads as skeletons", async () => {
    await withPage(async (page) => {
      const config = {
        agents: { entries: { main: { tools: { profile: "full" } } } },
      };
      const gateway = await installMockGateway(page, {
        featureMethods: [
          ...defaultControlUiFeatureMethods,
          "agents.list",
          "config.get",
          "tools.catalog",
          "tools.effective",
        ],
        heldMethods: ["tools.catalog", "tools.effective"],
        operatorScopes: ["operator.read"],
        methodResponses: {
          "agents.list": createAgentRoster({ main: "Main agent" }, "main", "agent"),
          "config.get": {
            ...configSnapshot(config, "settings-loading-tools"),
            sourceConfig: config,
            runtimeConfig: config,
          },
        },
      });
      await page.goto(`${suite.server.baseUrl}settings/agents/main/tools`);
      await gateway.waitForRequest("tools.catalog");
      await gateway.waitForRequest("tools.effective");
      const panel = page.locator("#agent-panel");
      await expectLoadingState(
        panel.locator(".settings-section", { hasText: "Tool preview" }).first(),
      );
      await expectLoadingState(
        panel.locator(".settings-section", { hasText: "Tool catalog" }).first(),
      );
    });
  });

  it.for([false, true])(
    "keeps accepted Custodian history steady on reopen (empty: %s)",
    async (empty) => {
      await withPage(async (page) => {
        const method = "openclaw.changes.list";
        const result = {
          entries: empty
            ? []
            : [
                {
                  at: Date.now() - 5_000,
                  id: "system-agent-audit:3",
                  kind: "operation",
                  source: "system-agent",
                  summary: "Set config gateway.port",
                  changedPaths: ["gateway.port"],
                },
              ],
        };
        const gateway = await installMockGateway(page, {
          featureMethods: [...defaultControlUiFeatureMethods, method],
          methodResponses: { [method]: result },
        });
        await page.goto(`${suite.server.baseUrl}custodian`);
        await waitForControlUiRoute(page, { pathname: "/custodian", routeId: "custodian" });
        const toggle = page.getByRole("button", { name: "History", exact: true });
        const history = page.locator(".custodian__history");
        const target = empty
          ? history.getByText("No recorded changes yet.")
          : history.locator("summary");
        await toggle.click();
        await target.waitFor();
        await page.evaluate(() => document.fonts.ready);
        const accepted = await target.boundingBox();
        await toggle.click();
        await history.waitFor({ state: "detached" });
        const after = await gateway.deferNext(method);
        await toggle.click();
        await gateway.waitForRequest(method, { after });
        expect(await target.isVisible()).toBe(true);
        expect(await target.boundingBox()).toEqual(accepted);
        expect(await history.getAttribute("aria-busy")).toBe("true");
        if (!empty) {
          await target.click();
        }
        await gateway.resolveDeferred(method, result);
        await expect.poll(() => history.getAttribute("aria-busy")).toBe("false");
        if (!empty) {
          expect(await history.getByText("gateway.port", { exact: true }).isVisible()).toBe(true);
          expect(await target.evaluate((node) => node === document.activeElement)).toBe(true);
        } else {
          expect(await target.boundingBox()).toEqual(accepted);
        }
      });
    },
  );

  it("renders the Channels config schema load as a skeleton", async () => {
    await withPage(async (page) => {
      const config = { channels: { whatsapp: { enabled: true } } };
      const gateway = await installMockGateway(page, {
        heldMethods: ["config.schema"],
        methodResponses: {
          "channels.pairing.list": emptyPairingSnapshot(),
          "channels.status": {
            ts: Date.now(),
            channelOrder: ["whatsapp"],
            channelLabels: { whatsapp: "WhatsApp" },
            channels: {
              whatsapp: {
                configured: true,
                linked: true,
                running: true,
                connected: true,
                reconnectAttempts: 0,
              },
            },
            channelAccounts: {},
            channelDefaultAccountId: {},
          },
          "config.get": configSnapshot(config, "settings-loading-channel-schema"),
        },
      });
      await page.goto(`${suite.server.baseUrl}settings/channels`);
      await waitForControlUiRoute(page, { pathname: "/settings/channels", routeId: "channels" });
      await gateway.waitForRequest("config.schema");
      await page
        .locator("button.channels-item, button.channels-item__detail", { hasText: "WhatsApp" })
        .first()
        .click();
      await expectLoadingState(page.locator(".channels-detail"));
    });
  });

  it("preserves the schema-driven Config spinner", async () => {
    await withPage(async (page) => {
      const gateway = await installMockGateway(page, {
        heldMethods: ["config.schema"],
        methodResponses: {
          "config.get": configSnapshot({}, "settings-loading-config-schema"),
        },
      });
      await page.goto(`${suite.server.baseUrl}settings/infrastructure`);
      await waitForControlUiRoute(page, {
        pathname: "/settings/infrastructure",
        routeId: "infrastructure",
      });
      await gateway.waitForRequest("config.schema");
      const panel = page.locator("#config-section-panel");
      const spinner = panel.locator(".config-loading__spinner");
      await spinner.waitFor({ state: "visible" });
      expect(await spinner.isVisible()).toBe(true);
      expect(await panel.locator(".settings-loading-skeleton").count()).toBe(0);
    });
  });

  it("keeps a failed first Secrets read out of the empty state and recovers with Retry", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, locale: "en-US" },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          featureMethods: [
            ...defaultControlUiFeatureMethods,
            "secrets.store.list",
            "secrets.store.set",
          ],
          heldMethods: ["secrets.store.list"],
          methodResponses: { "secrets.store.list": { entries: [] } },
        });
        await page.goto(new URL("settings/secrets", suite.server.baseUrl).href);
        await gateway.waitForRequest("secrets.store.list");
        const surface = page.locator("openclaw-secrets-page");
        await surface.locator(".settings-loading-skeleton").waitFor();
        const empty = surface.getByText("No secrets yet.", { exact: false });
        expect(await empty.count()).toBe(0);
        await gateway.rejectDeferred("secrets.store.list", {
          message: "Could not read the Secrets inventory",
        });
        const error = surface.getByRole("alert");
        await error.waitFor();
        expect(await error.textContent()).toContain("Could not read the Secrets inventory");
        const falseEmpty = await empty.count();
        const artifacts =
          process.env.OPENCLAW_CAPTURE_UI_PROOF === "1"
            ? createControlUiE2eArtifactDir("secrets-first-read")
            : undefined;
        if (artifacts) {
          const frame = await takeControlUiScreenshotFrame(page, surface, [error], {
            animations: "disabled",
          });
          await writeFile(path.join(artifacts, "failed.png"), frame.png);
        }
        await error.getByRole("button", { name: "Retry", exact: true }).click();
        await error.waitFor({ state: "hidden" });
        await empty.waitFor();
        expect(await error.count()).toBe(0);
        expect(await gateway.getRequests("secrets.store.list")).toHaveLength(2);
        if (artifacts) {
          const frame = await takeControlUiScreenshotFrame(page, surface, [empty], {
            animations: "disabled",
          });
          await writeFile(path.join(artifacts, "empty.png"), frame.png);
        }
        expect(falseEmpty, "A failed inventory read is not proof that no secrets exist").toBe(0);
      },
    );
  });

  it("wraps row-shaped loading controls at the compact breakpoint", async () => {
    await suite.withPage(
      {
        colorScheme: "dark",
        locale: "en-US",
        serviceWorkers: "block",
        viewport: { height: 844, width: 390 },
      },
      async ({ page }) => {
        await installMockGateway(page, {
          featureMethods: ["secrets.store.list"],
          heldMethods: ["secrets.store.list"],
        });
        await page.goto(`${suite.server.baseUrl}settings/secrets`);
        const row = page.locator(".settings-loading-skeleton__row").first();
        const text = row.locator(".settings-row__text");
        const control = row.locator(".settings-row__control");
        await row.waitFor();
        const [textBox, controlBox] = await Promise.all([
          text.boundingBox(),
          control.boundingBox(),
        ]);
        expect(textBox).not.toBeNull();
        expect(controlBox).not.toBeNull();
        expect(controlBox!.y).toBeGreaterThanOrEqual(textBox!.y + textBox!.height);
        await expectLoadingState(page.locator(".settings-page").first());
      },
    );
  });

  it("keeps the search field in place while Settings navigation loads", async () => {
    await withPage(async (page) => {
      const sidebar = await holdModuleResponse(
        page,
        /\/src\/components\/settings-sidebar-shell\.tsx/,
      );
      await installMockGateway(page);
      const search = page.locator(".settings-sidebar__search");
      try {
        await page.goto(`${suite.server.baseUrl}settings/appearance`);
        await sidebar.request;
        const pending = await search.boundingBox();
        expect(pending).not.toBeNull();
        expect(await page.locator(".settings-sidebar__item").count()).toBe(0);
        sidebar.release();
        await page.locator(".settings-sidebar__item--active").waitFor();
        expect(await search.boundingBox()).toEqual(pending);
      } finally {
        sidebar.release();
      }
    });
  });
});
