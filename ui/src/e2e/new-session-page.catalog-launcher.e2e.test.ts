import { expect, it } from "vitest";
import { CONTROL_UI_BOOTSTRAP_CONFIG_PATH } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { createMockGatewayControls } from "../test-helpers/control-ui-e2e-controls.ts";
import {
  createControlUiMockBootstrapConfig,
  createControlUiMockGatewayInitScript,
} from "../test-helpers/control-ui-e2e.ts";
import {
  cliAgentCatalog,
  TERMINAL_START_FEATURE_METHODS,
} from "./new-session-page.native-terminal.test-support.ts";
import { navigationAgents } from "./new-session-page.navigation-fixtures.test-support.ts";
import {
  createNewSessionPageE2eSuite,
  installMockGateway,
} from "./new-session-page.test-support.ts";

const suite = createNewSessionPageE2eSuite();
const viewport = { width: 1280, height: 820 };
const baseCatalog = cliAgentCatalog(true);
const catalog = {
  ...baseCatalog,
  id: "codex",
  label: "Codex",
  hosts: [
    {
      ...baseCatalog.hosts[0]!,
      label: "Gateway",
      sessions: [
        {
          threadId: "project-review",
          name: "Project review",
          status: "stored",
          archived: false,
          canContinue: true,
          canArchive: false,
        },
      ],
    },
  ],
};
const scenario = (agentId: string) => ({
  defaultAgentId: agentId,
  sessionKey: `agent:${agentId}:main`,
  cliAgentsEnabled: true,
  terminalEnabled: true,
  workspace: "/workspace/project",
  featureMethods: [...TERMINAL_START_FEATURE_METHODS],
  methodResponses: {
    "sessions.catalog.list": { catalogs: [catalog] },
    "agents.list": navigationAgents([agentId]),
  },
});
suite.define(() => {
  it("does not reassign a stale catalog launcher to the destination tab's default agent", async () =>
    suite.withPage(
      { viewport, locale: "en-US", colorScheme: "light", serviceWorkers: "block" },
      async ({ context, page }) => {
        const source = await installMockGateway(page, scenario("research"));
        await page.goto(suite.server.baseUrl + "chat/research");
        const launcher = page.getByRole("link", { name: "New session — Codex", exact: true });
        await page
          .locator('[data-session-section="catalog:codex"] .sidebar-recent-sessions__head')
          .hover();
        await launcher.waitFor();
        const href = "/new?agent=research&catalog=codex";
        expect(await launcher.getAttribute("href")).toBe(href);
        const destination = { ...scenario("main"), heldMethods: ["agents.list"] };
        await context.route(`**${CONTROL_UI_BOOTSTRAP_CONFIG_PATH}`, (route) =>
          route.fulfill({ json: createControlUiMockBootstrapConfig(destination) }),
        );
        await context.addInitScript({ content: createControlUiMockGatewayInitScript(destination) });
        const [tab] = await Promise.all([
          context.waitForEvent("page"),
          launcher.click({ button: "middle" }),
        ]);
        await tab.waitForURL(new URL(href, suite.server.baseUrl).href);
        const gateway = createMockGatewayControls(
          tab,
          "agent:main:main",
          [],
          destination.methodResponses,
        );
        await gateway.waitForRequest("agents.list");
        const targeted = () =>
          gateway.getRequests("sessions.catalog.list", { catalogId: "codex", limitPerHost: 1 });
        expect(await targeted()).toEqual([]);
        await gateway.resolveDeferred("agents.list", destination.methodResponses["agents.list"]);
        const message = tab.locator(".new-session-page__message");
        const title = tab.getByText("Agent unavailable", { exact: true });
        await title.waitFor();
        expect(await targeted()).toEqual([]);
        expect(await message.count()).toBe(0);
        await tab
          .getByRole("status")
          .filter({ has: title })
          .getByRole("link", { name: "New session", exact: true })
          .click();
        await tab.waitForURL(suite.server.baseUrl + "new");
        await tab.getByRole("heading", { name: "Main", exact: true }).waitFor();
        expect(await message.inputValue()).toBe("");
        await message.fill("A separate unsent draft");
        await tab.goBack();
        await title.waitFor();
        expect(await message.count()).toBe(0);

        // The source tab still lists Research: the same launcher is usable there.
        await launcher.click();
        await source.waitForRequest("sessions.catalog.list", {
          match: { agentId: "research", catalogId: "codex", limitPerHost: 1 },
        });
        await page
          .locator(".new-session-page__runtime")
          .getByText("Codex", { exact: true })
          .waitFor();
        await page.locator(".new-session-page__message").fill("Keep this in Research");
        for (const method of [
          "sessions.create",
          "sessions.dispatch",
          "sessions.catalog.startTerminal",
          "chat.send",
          "terminal.open",
        ]) {
          expect(await gateway.getRequests(method)).toEqual([]);
          expect(await source.getRequests(method)).toEqual([]);
        }
      },
    ));
});
