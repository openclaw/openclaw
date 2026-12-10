// Control UI tests cover links that open one setting: arrival, mark, focus and no writes.
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { findControlUiSetting } from "../../../src/shared/control-ui-settings/index.ts";
import { visibleSettingsNavigationGroups } from "../app-navigation.ts";
import { pathForRoute } from "../app-route-paths.ts";
import { REDACTED_SENTINEL } from "../lib/config-form-utils.ts";
import { configSettingSection } from "../lib/config-setting-id.ts";
import { sourceConfigSnapshot } from "../lib/config/config-snapshot.test-support.ts";
import { SETTINGS_ROW_SELECTOR } from "../lib/settings-row-classes.ts";
import { createReadToolCatalog } from "../pages/agents/panels-tools-skills.test-support.ts";
import { emptyPairingSnapshot } from "../pages/channels/pairing.test-support.ts";
import { configPageForSection } from "../pages/config/config-sections.ts";
import { waitForControlUiInitialRoster } from "../test-helpers/control-ui-e2e-readiness.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import {
  configSchema,
  createConfigSuite,
  objectSchema,
  pageRunner,
  settingsPageOptions,
} from "./config-composer-fixtures.test-support.ts";

const suite = createConfigSuite("Control UI settings deep link mocked Gateway E2E");
const withPage = pageRunner(suite, settingsPageOptions);

const models = [
  { id: "gpt-5.5", name: "GPT-5.5", provider: "openai", available: true },
  { id: "gpt-5-mini", name: "GPT-5 mini", provider: "openai", available: true },
];
const reviewer = {
  sessions: { others: "invited", maxInvitedAccess: "send" },
  agents: ["main"],
  scopes: ["operator.sessions.read"],
};
const rolesGateway = { roles: { definitions: { reviewer } } };
const gatewayScenario = {
  models,
  methodResponses: {
    "config.get": sourceConfigSnapshot(
      { agents: { defaults: { model: "openai/gpt-5.5" } }, gateway: rolesGateway },
      "settings-deep-link-e2e",
    ),
    "models.list": { models },
    // Thinking levels show the agent's Thinking row, which hides without them.
    "agents.list": {
      agents: [{ id: "main", name: "Main", thinkingLevels: [{ id: "low", label: "Low" }] }],
      defaultId: "main",
      mainKey: "main",
      scope: "per-sender",
    },
    "models.authStatus": {
      ts: Date.now(),
      providers: [
        {
          provider: "openai",
          displayName: "OpenAI",
          status: "ok",
          profiles: [{ profileId: "openai:alex", type: "oauth", status: "ok" }],
        },
      ],
    },
    "usage.status": { updatedAt: Date.now(), providers: [] },
    "sessions.usage": { aggregates: { byProvider: [] } },
  },
};
const WRITE_METHODS = ["config.set", "config.patch", "config.apply"] as const;
const settingRow = (page: Page, id: string) => page.locator(`[id=${JSON.stringify(id)}]`);
/** The link a message carries for a setting, as the server will build it. */
function placeHref(id: string) {
  const place = findControlUiSetting(id);
  const page = place?.page;
  const path = page
    ? `${page.path}${page.agent ? `/main${page.agentPanel ? `/${page.agentPanel}` : ""}` : ""}`
    : pathForRoute(configPageForSection(configSettingSection(id) ?? id));
  return `${path}${page?.role ? "?role=reviewer" : ""}#${id}`;
}
const placeUrl = (id: string) => `${suite.server.baseUrl}${placeHref(id).slice(1)}`;

async function expectArrival(page: Page, row: Locator, title: string) {
  await expect.poll(() => row.getAttribute("data-settings-arrival")).toBe("");
  // The row sits clear of the viewport edges, with its neighbors around it.
  const box = (await row.boundingBox())!;
  expect(box.y).toBeGreaterThan(40);
  expect(box.y + box.height).toBeLessThan(page.viewportSize()!.height - 40);
  expect(await row.evaluate((element) => element === document.activeElement)).toBe(true);
  expect(await row.locator(".settings-row__title").first().textContent()).toContain(title);
  expect(await row.evaluate((element) => getComputedStyle(element).boxShadow)).not.toContain(
    "inset",
  );
}

async function expectNoWrites(gateway: Awaited<ReturnType<typeof installMockGateway>>) {
  for (const method of [
    ...WRITE_METHODS,
    "exec.approvals.set",
    "models.authOrderSet",
    "users.setRole",
  ]) {
    expect(await gateway.getRequests(method), method).toHaveLength(0);
  }
}

suite.define(() => {
  it.each([
    ["gateway.roles.default", "roles", "config.get", "select"],
    ["role.scopes.approvals", "roles?role=reviewer", "config.get", "input"],
    ["cloudWorkersPage.profile.ttl", "cloud-workers", "config.get", "input"],
    ["mcp.servers.docs.enabled", "mcp", "config.get", '[role="switch"]'],
    [
      "mcp.servers.docs.command.enabled",
      "mcp",
      "config.get",
      '[role="switch"]',
      'mcp.servers["docs.command"].enabled',
    ],
    ["mcp.servers.docs.command", "mcp", "config.get", 'input[aria-label="Command"]'],
    ['mcp.servers["docs.command"].requestTimeoutMs', "mcp", "config.get", "input"],
    ["agent.tools.access.read", "agents/main/tools", "tools.catalog", '[role="switch"]'],
    ["devices.execApprovals.allowlist.main", "devices", "exec.approvals.get", "textarea"],
    ["devices.execApprovals.agents.main.ask", "devices", "exec.approvals.get", "select"],
    [
      "modelProviders.profileOrder.openai",
      "model-providers",
      "models.authStatus",
      ".model-providers__profile-grip",
    ],
  ])(
    "lands on the custom row %s after its data arrives",
    async (id, route, delayed, control, canonicalId?: string) => {
      await withPage(async ({ page }) => {
        const { buildConfigSchemaCore } = await import("../../../src/config/schema.ts");
        const config = {
          agents: { entries: { main: { name: "Main" } } },
          mcp: {
            servers: {
              docs: { command: "docs" },
              "docs.command": { command: "other", requestTimeoutMs: 15000 },
              "docs.enabled": { command: "third" },
            },
          },
          gateway: rolesGateway,
        };
        const profiles = ["one", "two"].map((name) => ({
          profileId: "openai:" + name,
          type: "oauth",
          status: "ok",
        }));
        const gateway = await installMockGateway(page, {
          ...gatewayScenario,
          featureMethods: [
            ...defaultControlUiFeatureMethods,
            "tools.catalog",
            "exec.approvals.get",
            "models.authOrderSet",
          ],
          methodDelays: { [delayed]: 250 },
          methodResponses: {
            ...gatewayScenario.methodResponses,
            "config.get": sourceConfigSnapshot(config, "custom-rows"),
            "config.schema": buildConfigSchemaCore(),
            "tools.catalog": createReadToolCatalog(),
            "device.pair.list": { pending: [], paired: [] },
            "node.list": { nodes: [] },
            "system-presence": [],
            "environments.list": { environments: [] },
            "exec.approvals.get": {
              exists: true,
              hash: "rules",
              file: { version: 1, agents: { main: { allowlist: [{ pattern: "docs" }] } } },
            },
            "models.authStatus": {
              ts: Date.now(),
              providers: [
                {
                  provider: "openai",
                  displayName: "OpenAI",
                  status: "ok",
                  profiles,
                  profileOrder: profiles.map((p) => p.profileId),
                },
              ],
            },
          },
        });
        expect(placeHref(id)).toBe(`/settings/${route}#${id}`);
        await page.goto(placeUrl(id));
        const row = settingRow(page, canonicalId ?? id);
        await expect.poll(() => row.locator(control).first().isVisible()).toBe(true);
        await expect
          .poll(() =>
            row.evaluate(
              (el) => el.hasAttribute("data-settings-arrival") && el === document.activeElement,
            ),
          )
          .toBe(true);
        if (id === "cloudWorkersPage.profile.ttl") {
          await row.locator("input").fill("10h");
          const os = "cloudWorkersPage.profile.operatingSystem";
          const followOperatingSystem = () =>
            page.evaluate((field) => {
              window.openclawControlUi!.navigate("cloud-workers", { hash: `#${field}` });
            }, os);
          const focusedId = () => page.evaluate(() => document.activeElement?.id);
          await followOperatingSystem();
          await expect.poll(focusedId).toBe(os);
          expect(await row.locator("input").inputValue()).toBe("10h");
          await page.getByRole("button", { name: "Cancel", exact: true }).click();
          await expect.poll(() => row.count()).toBe(0);
          await followOperatingSystem();
          await expect.poll(focusedId).toBe(os);
        }
        if (id === "agent.tools.access.read") {
          expect(await row.locator("..").getAttribute("id")).toBe("agent-tool-read");
        }
        if (route === "mcp" && id.endsWith(".enabled")) {
          expect(await page.locator(".mcp-server-row--open").count()).toBe(0);
        }
        if (id.endsWith(".requestTimeoutMs")) {
          await page.locator(".mcp-server-row--open .config-advanced-disclosure > summary").click();
          await expect.poll(() => row.count()).toBe(0);
        }
        await expectNoWrites(gateway);
      });
    },
  );

  it.each(["no-preference", "reduce"] as const)(
    "opens a chat setting link without editing it (%s)",
    async (reducedMotion) => {
      await withPage(async ({ page }) => {
        const id = "agents.defaults.model.fallbacks";
        const link = `[Set up a fallback model](${placeHref(id)})`;
        await page.emulateMedia({ reducedMotion });
        const gateway = await installMockGateway(page, {
          ...gatewayScenario,
          presenceUsers: [{ id: "reader", name: "Reader", self: true }],
          methodResponses: {
            ...gatewayScenario.methodResponses,
            "users.prefs.get": { status: "ok", entries: { "ui.accent": "#52c99a" } },
          },
          historyMessages: [{ role: "assistant", content: link }],
        });
        await page.goto(`${suite.server.baseUrl}chat`);
        const anchor = page.getByRole("link", { name: "Set up a fallback model" });
        if (reducedMotion === "reduce") {
          await anchor.click();
        } else {
          await anchor.focus();
          await page.keyboard.press("Shift+Tab");
          await page.keyboard.press("Tab");
          expect(await anchor.evaluate((el) => el.matches(":focus-visible"))).toBe(true);
          await page.keyboard.press("Enter");
        }
        await expect.poll(() => new URL(page.url()).pathname).toBe("/settings/model-providers");
        expect(new URL(page.url()).hash).toBe("#agents.defaults.model.fallbacks");
        const row = settingRow(page, id);
        await expectArrival(page, row, "Fallback model");
        // A row that is not a control is named for screen readers by its title.
        expect(await row.getAttribute("role")).toBe("group");
        expect(await row.getAttribute("aria-labelledby")).toBe(`${id}-title`);
        if (reducedMotion === "reduce") {
          const paint = await row.evaluate((element) => {
            const probe = document.createElement("span");
            probe.style.backgroundColor = "var(--accent-subtle)";
            element.append(probe);
            const expected = getComputedStyle(probe).backgroundColor;
            probe.remove();
            const style = getComputedStyle(element);
            return [style.getPropertyValue("--accent").trim(), style.backgroundColor, expected];
          });
          expect(paint[0]).toBe("#52c99a");
          expect(paint[1]).toBe(paint[2]);
          expect(await row.evaluate((el) => el.getAnimations().length)).toBe(0);
        }
        await expect
          .poll(() => row.getAttribute("data-settings-arrival"), { timeout: 5000 })
          .toBeNull();
        expect(await row.evaluate((el) => getComputedStyle(el).boxShadow)).toBe("none");
        expect(await row.evaluate((el) => el === document.activeElement)).toBe(true);
        expect(await row.evaluate((el) => el.getAnimations().length)).toBe(0);
        if (reducedMotion !== "reduce") {
          expect(await row.evaluate((el) => getComputedStyle(el).outlineOffset)).toBe("-2px");
          await page.keyboard.press("Tab");
          expect(await row.evaluate((el) => el.contains(document.activeElement))).toBe(true);
        }
        await expectNoWrites(gateway);
      });
    },
  );

  it("lands on the newly revealed field and ends the mark on a key press", async () => {
    const { buildConfigSchemaCore } = await import("../../../src/config/schema.ts");
    const schema = buildConfigSchemaCore();
    await withPage(async ({ page }) => {
      const gateway = await installMockGateway(page, {
        ...gatewayScenario,
        methodResponses: { ...gatewayScenario.methodResponses, "config.schema": schema },
      });
      // Opening the enclosing disclosure mounts its exact field even without a saved policy.
      const allow = "agents.defaults.modelPolicy.allow";
      await page.goto(placeUrl(allow));
      await expectArrival(page, settingRow(page, allow), "Allowed models");
      await page.goto(placeUrl("local.customTheme"));
      await expectArrival(page, settingRow(page, "local.customTheme"), "Import from tweakcn");
      // A key press ends the mark and edits nothing.
      await page.goto(placeUrl("gateway.publicOrigin"));
      const row = settingRow(page, "gateway.publicOrigin");
      await expectArrival(page, row, "Public origin");
      await page.keyboard.press("Shift");
      await expect.poll(() => row.getAttribute("data-settings-arrival")).toBeNull();
      await expectNoWrites(gateway);
    });
  });

  it("gives every schema setting row one unique ID", async () => {
    const { buildConfigSchemaCore } = await import("../../../src/config/schema.ts");
    const schema = buildConfigSchemaCore();
    const sections = Object.keys(schema.schema.properties ?? {}).flatMap((section) => {
      const routeId = configPageForSection(section);
      // Memory, Plugins and Updates build their own rows; those get IDs with the other
      // hand-built pages.
      return routeId === "memory" || routeId === "plugin-settings" || routeId === "updates"
        ? []
        : [{ section, routeId }];
    });
    expect(sections.length).toBeGreaterThan(20);
    await withPage(async ({ page }) => {
      await installMockGateway(page, {
        ...gatewayScenario,
        methodResponses: { ...gatewayScenario.methodResponses, "config.schema": schema },
      });
      const failures: string[] = [];
      const visitedPages = new Set<string>();
      let checked = 0;
      for (const { section, routeId } of sections) {
        const formId = `config-section-${section}`;
        const search = `?section=${section}&advanced=1`;
        const hash = `#${formId}`;
        const url = `${suite.server.baseUrl}${pathForRoute(routeId).slice(1)}${search}${hash}`;
        // Cold-load every page; changing sections only needs the existing Settings router.
        if (visitedPages.has(routeId)) {
          await page.evaluate(
            (destination) => {
              window.openclawControlUi!.navigate(destination.routeId, destination.options);
            },
            { routeId, options: { search, hash } },
          );
          await page.waitForURL(url);
          await waitForControlUiInitialRoster(page);
        } else {
          await page.goto(url);
          visitedPages.add(routeId);
        }
        // Sections a page replaces with its own editor render no schema form.
        const rendered = await page
          .locator(`[id="${formId}"] .settings-row`)
          .first()
          .waitFor({ timeout: 4000 })
          .then(
            () => true,
            () => false,
          );
        if (!rendered) {
          continue;
        }
        const audit = () =>
          page.evaluate((sectionElementId) => {
            const element = document.getElementById(sectionElementId);
            // The page replaces the form once while its first reads settle.
            if (!element) {
              return null;
            }
            // A setting row names itself. The disclosure that reveals advanced rows is not a
            // setting, and a map without a label of its own is named by its section.
            const rows = [...element.querySelectorAll<HTMLElement>(".settings-row")].filter(
              (row) => {
                const title = row.querySelector(
                  ":scope > .settings-row__text > .settings-row__title",
                );
                return (
                  title &&
                  !row.classList.contains("settings-disclosure__summary") &&
                  !(
                    row.matches(".cfg-map > .cfg-collection-row") &&
                    title.textContent?.trim() === "Custom entries"
                  )
                );
              },
            );
            const ids = rows.map((row) => row.id).filter(Boolean);
            return {
              unnamed: rows
                .filter((row) => !row.id)
                .map((row) => row.querySelector(".settings-row__title")!.textContent!.trim()),
              duplicates: [...new Set(ids.filter((key, index) => ids.indexOf(key) !== index))],
              foreign: rows
                .map((row) => row.id)
                .filter(
                  (rowId) =>
                    rowId &&
                    !rowId.startsWith(`${element.id.slice(15)}.`) &&
                    !rowId.startsWith(`${element.id.slice(15)}[`),
                ),
            };
          }, formId);
        let result = await audit();
        for (let attempt = 0; attempt < 10 && !result; attempt += 1) {
          await page.waitForTimeout(200);
          result = await audit();
        }
        if (!result) {
          continue;
        }
        checked += 1;
        for (const [problem, values] of Object.entries(result)) {
          if (values.length > 0) {
            failures.push(`${section}: ${problem} ${values.slice(0, 8).join(", ")}`);
          }
        }
      }
      expect(failures).toEqual([]);
      expect(checked).toBeGreaterThan(15);
    });
  });

  it("names every row on every Settings page and opens each from its link", async () => {
    const { buildConfigSchemaCore } = await import("../../../src/config/schema.ts");
    const schema = buildConfigSchemaCore();
    const paths = [
      ...visibleSettingsNavigationGroups(true).flatMap((group) =>
        group.routes.map((routeId) => pathForRoute(routeId)),
      ),
      pathForRoute("ai-agents"),
      `${pathForRoute("roles")}?role=reviewer`,
      ...["overview", "tools", "skills", "channels", "cron", "memory"].map(
        (panel) => `/settings/agents/main/${panel}`,
      ),
    ];
    await withPage(async ({ page }) => {
      await installMockGateway(page, {
        ...gatewayScenario,
        methodResponses: { ...gatewayScenario.methodResponses, "config.schema": schema },
      });
      const failures: string[] = [];
      const linked = new Set<string>();
      let rows = 0;
      for (const path of new Set(paths)) {
        await page.goto(`${suite.server.baseUrl}${path.slice(1)}`);
        await page
          .locator("main .settings-page, main .settings-row")
          .first()
          .waitFor({ timeout: 4000 })
          .catch(() => {});
        // Late reads add rows; give them one settle window before counting.
        await page.waitForTimeout(400);
        const result = await page.evaluate((selector) => {
          const found = [...document.querySelectorAll<HTMLElement>(`main :is(${selector})`)];
          const ids = found.filter((row) => row.id).map((row) => row.id);
          return {
            count: found.length,
            ids,
            unnamed: found
              .filter((row) => !row.id && !row.hasAttribute("data-settings-info"))
              .map(
                (row) =>
                  row.querySelector(".settings-row__title")?.textContent?.trim() ?? row.className,
              ),
            duplicates: [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))],
          };
        }, SETTINGS_ROW_SELECTOR);
        rows += result.count;
        for (const id of result.ids) {
          if (findControlUiSetting(id)) {
            linked.add(id);
          }
        }
        if (result.unnamed.length > 0) {
          failures.push(`${path}: rows without a setting ID: ${result.unnamed.join(", ")}`);
        }
        if (result.duplicates.length > 0) {
          failures.push(`${path}: repeated setting IDs: ${result.duplicates.join(", ")}`);
        }
      }
      expect(failures).toEqual([]);
      expect(rows).toBeGreaterThan(300);
      expect(linked.has("role.sessions.invitedTools")).toBe(true);

      // Every listed row the page drew opens from the link a message would carry.
      const missed: string[] = [];
      for (const id of linked) {
        await page.goto(placeUrl(id));
        const marked = settingRow(page, id).and(page.locator("[data-settings-arrival]"));
        const arrived = await marked
          .waitFor({ timeout: 6000 })
          .then(async () => (await marked.boundingBox())!.y < page.viewportSize()!.height)
          .catch(() => false);
        if (!arrived) {
          missed.push(id);
        }
      }
      expect(missed).toEqual([]);
      expect(linked.size).toBeGreaterThan(80);
    });
    // Two passes over every Settings page; each visit is a full load against the mock Gateway.
  }, 600_000);

  it("opens the linked Search provider field without editing its credential", async () => {
    await withPage(async ({ page }) => {
      const plugin = ["plugins", "entries", "example", "config"];
      const configPath = [...plugin, "search"];
      const keyPath = [...plugin, "apiKey"];
      const endpoint = [...configPath, "endpoint"].join(".");
      const config = {
        plugins: { entries: { example: { config: { apiKey: REDACTED_SENTINEL } } } },
      };
      const schema = configPath.reduceRight(
        (child, name) => objectSchema("", { [name]: child }),
        objectSchema("", { endpoint: { type: "string", title: "Search endpoint" } }),
      );
      const available = { configured: true, installed: true, available: true, hint: "" };
      const gateway = await installMockGateway(page, {
        methodDelays: { "webSearch.status": 250 },
        methodResponses: {
          "config.get": sourceConfigSnapshot(config),
          "config.schema": configSchema(schema),
          "plugins.credentials.inspect": { baseHash: "hash-1", credential: { kind: "literal" } },
          "webSearch.status": {
            enabled: true,
            provider: "other",
            agentId: "main",
            model: { provider: "example", id: "local", runtime: "pi" },
            route: { kind: "managed", provider: "other", label: "Other", testable: true },
            providers: [
              {
                ...available,
                id: "other",
                pluginId: "other",
                label: "Other",
                requiresCredential: false,
                credentialSource: "none",
                configPath: [],
              },
              {
                ...available,
                id: "example-search",
                pluginId: "example",
                label: "Example Search",
                requiresCredential: true,
                credentialSource: "config",
                configPath,
                credential: { path: keyPath, label: "Search API key", envVars: [] },
              },
            ],
          },
        },
      });
      await page.goto(`${suite.server.baseUrl}settings/search#${endpoint}`);
      const provider = settingRow(page, "search.providers.example-search");
      await provider.waitFor();
      await expect.poll(() => provider.getAttribute("aria-expanded")).toBe("true");
      expect(await settingRow(page, "search.providers.other").getAttribute("aria-expanded")).toBe(
        "false",
      );
      await expectArrival(page, settingRow(page, endpoint), "Search endpoint");

      await provider.click();
      const refresh = page.getByRole("button", { name: "Refresh search status" });
      await refresh.click();
      await expect
        .poll(async () => (await gateway.getRequests("webSearch.status")).length)
        .toBeGreaterThan(1);
      await expect.poll(() => refresh.isEnabled()).toBe(true);
      expect(await provider.getAttribute("aria-expanded")).toBe("false");

      // A credential may live outside this provider's config subtree.
      await page.evaluate(
        (id) => window.openclawControlUi!.navigate("search", { hash: "#" + id }),
        keyPath.join("."),
      );
      const credential = settingRow(page, keyPath.join("."));
      await expectArrival(page, credential, "Search API key");
      const input = credential.locator("input");
      expect(await input.getAttribute("type")).toBe("password");
      expect(await input.inputValue()).toBe("");
      const inspections = await gateway.getRequests("plugins.credentials.inspect");
      expect(inspections.length).toBeGreaterThan(0);
      for (const inspection of inspections) {
        expect(inspection.params).not.toHaveProperty("reveal", true);
      }
      await expectNoWrites(gateway);
    });
  });

  it("opens a plugin's setting from its link", async () => {
    await withPage(async ({ page }) => {
      await installMockGateway(page, {
        ...gatewayScenario,
        methodResponses: {
          ...gatewayScenario.methodResponses,
          "channels.status": {
            ts: Date.now(),
            channelOrder: ["whatsapp"],
            channelLabels: { whatsapp: "WhatsApp" },
            channels: { whatsapp: { configured: true, linked: true, running: true } },
            channelAccounts: {},
            channelDefaultAccountId: {},
          },
          "channels.pairing.list": emptyPairingSnapshot(),
        },
      });
      // The WhatsApp plugin draws this row inside the channel's detail.
      await page.goto(
        `${suite.server.baseUrl}settings/channels?channel=whatsapp#plugin.whatsapp.linkedPhone`,
      );
      await expectArrival(page, settingRow(page, "plugin.whatsapp.linkedPhone"), "Linked");
    });
  });
});
