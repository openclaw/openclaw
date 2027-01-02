import type { Page } from "playwright";
import { expect, it } from "vitest";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import {
  waitForControlUiGatewayReady,
  waitForControlUiGatewayReconnecting,
} from "../test-helpers/control-ui-e2e-readiness.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { agentRoster } from "./agent-roster.test-support.ts";
import { createControlUiE2eContextOptions } from "./control-ui-e2e-suite.test-support.ts";
import {
  controlUiSessionPath,
  captureUiProof,
  captureUiProofEnabled,
  createSessionManagementE2eSuite,
  installMockGateway,
} from "./session-management.test-support.ts";

const suite = createSessionManagementE2eSuite();
const rows = ["main", "writer"].flatMap((agentId) =>
  Array.from({ length: 200 }, (_, index) =>
    createControlUiSessionRow(
      `agent:${agentId}:${index === 0 ? "main" : `dashboard:item-${index}`}`,
      `${agentId === "main" ? "Main" : "Writer"} project ${index}`,
      1_789_540_000_000 - index * 1_000,
      { agentId },
    ),
  ),
);

async function switchAgent(page: Page, agentId: string): Promise<void> {
  const sidebar = page.locator("openclaw-app-sidebar");
  await sidebar.getByRole("button", { name: /Switch agent/ }).click();
  await sidebar.locator(`[data-value="agent:${agentId}"]`).click();
}

function projectRow(page: Page, agentId: string) {
  return page
    .locator(`openclaw-app-sidebar [data-session-key="agent:${agentId}:dashboard:item-1"]`)
    .first();
}

suite.define(() => {
  it("retrieves the roster when the agent menu opens after a failed chat startup read", () =>
    suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const gateway = await installMockGateway(
        page,
        {
          awaitInitialRoster: false,
          sessionKey: "agent:main:main",
          methodResponses: {
            "agents.list": agentRoster({ main: "Main", writer: "Writer" }, "main", "per-sender"),
          },
        },
        {
          afterInitScript: `
            window.openclawControlUiE2eGateway.deferNext("agents.list");
            window.openclawControlUiE2eGateway.deferNext("sessions.messages.subscribe");
          `,
        },
      );
      const failRosterRead = async () => {
        await gateway.rejectDeferred("agents.list", {
          code: "UNAVAILABLE",
          message: "Temporary roster failure",
        });
        await expect
          .poll(() => evaluateControlUiContext(page, ({ agents }) => agents.state.agentsError))
          .toContain("Temporary roster failure");
      };
      await page.goto(new URL(controlUiSessionPath("agent:main:main"), suite.server.baseUrl).href);
      await waitForControlUiGatewayReady(page);
      await gateway.waitForRequest("agents.list");
      await gateway.waitForRequest("sessions.messages.subscribe");
      const sidebar = page.locator("openclaw-app-sidebar");
      const menu = sidebar.getByRole("button", { name: /Agent menu|Switch agent/ });
      await menu.waitFor();
      await failRosterRead();
      const after = await gateway.deferNext("agents.list");
      await gateway.resolveDeferred("sessions.messages.subscribe");
      await gateway.waitForRequest("agents.list", { after });
      await failRosterRead();
      await menu.click();
      await sidebar.locator('[data-value="agent:writer"]').waitFor({ timeout: 4000 });
      expect(await gateway.getRequests("agents.list")).toHaveLength(3);
    }));

  it.each(["healthy", "transient failure", "scoped roster"] as const)(
    "opens the switcher after ordinary navigation (%s)",
    async (scenario) => {
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const readError = "Synthetic agent roster unavailable";
        const scoped = scenario === "scoped roster";
        const transient = scenario === "transient failure";
        const roster = agentRoster(
          scoped ? { main: "Main" } : { main: "Main", writer: "Writer" },
          "main",
          "per-sender",
        );
        const gateway = await installMockGateway(page, {
          awaitInitialRoster: false,
          methodResponses: {
            "agents.list": transient
              ? { sequence: [{ __mockError: { code: "UNAVAILABLE", message: readError } }, roster] }
              : roster,
          },
        });
        await page.goto(new URL("systems", suite.server.baseUrl).href);
        await waitForControlUiGatewayReady(page);
        await gateway.waitForRequest("agents.list");
        const rosterState = () =>
          evaluateControlUiContext(page, ({ agents }) => ({
            loaded: agents.state.agentsList !== null,
            error: agents.state.agentsError,
            loading: agents.state.agentsLoading,
          }));
        await expect
          .poll(async () => {
            const state = await rosterState();
            return !state.loading && (state.loaded || state.error?.includes(readError));
          })
          .toBe(true);

        const sidebar = page.locator("openclaw-app-sidebar");
        await sidebar.getByRole("button", { name: "Pages", exact: true }).click();
        await sidebar
          .locator(".sidebar-pages-menu")
          .getByRole("link", { name: "Dashboards", exact: true })
          .click();
        await expect.poll(() => new URL(page.url()).pathname).toBe("/dashboards");
        await sidebar.getByRole("button", { name: /Agent menu|Switch agent/ }).click();
        const writer = sidebar.locator('[data-value="agent:writer"]');
        await expect
          .poll(async () => ({
            rosterReads: (await gateway.getRequests("agents.list")).length,
            writerVisible: await writer.isVisible(),
            ...(await rosterState()),
          }))
          .toEqual({
            rosterReads: transient ? 2 : 1,
            writerVisible: !scoped,
            error: null,
            loaded: true,
            loading: false,
          });
        if (!scoped) {
          await writer.click();
          await expect
            .poll(() => new URL(page.url()).pathname)
            .toBe(controlUiSessionPath("agent:writer:main"));
        }
      });
    },
  );

  it("opens the selected agent's chat when switching during reconnect", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const gateway = await installMockGateway(page, {
        subscriptionInitialHistory: false,
        sessions: ["main", "writer"].map((agentId) =>
          createControlUiSessionRow(`agent:${agentId}:main`, agentId, 1_789_540_000_000, {
            agentId,
          }),
        ),
        historyMessages: [{ role: "assistant", content: "Synthetic agent-switch conversation." }],
        methodResponses: {
          "agents.list": agentRoster({ main: "Main", writer: "Writer" }, "main", "per-sender"),
        },
      });
      await page.goto(`${suite.server.baseUrl}chat/main`);
      await page.getByText("Synthetic agent-switch conversation.", { exact: true }).waitFor();
      await gateway.setOnline(false);
      await waitForControlUiGatewayReconnecting(page);

      await switchAgent(page, "writer");
      await expect.poll(() => new URL(page.url()).pathname).toBe("/chat/writer");

      await gateway.setOnline(true);
      await waitForControlUiGatewayReady(page);
      await gateway.waitForRequest("chat.startup", { match: { sessionKey: "agent:writer:main" } });
      await expect.poll(() => new URL(page.url()).pathname).toBe("/chat/writer");
    });
  });

  it("shows selected rows before history and restores warm rows before the replacement list", async () => {
    await suite.withPage(
      {
        ...createControlUiE2eContextOptions(),
        ...(captureUiProofEnabled
          ? { recordVideo: { dir: suite.artifactDir, size: { width: 1280, height: 900 } } }
          : {}),
      },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          subscriptionInitialHistory: false,
          sessions: rows,
          historyMessages: [{ role: "assistant", content: "Synthetic agent-switch conversation." }],
          methodResponses: {
            "agents.list": agentRoster({ main: "Main", writer: "Writer" }, "main", "per-sender"),
          },
        });
        await page.goto(`${suite.server.baseUrl}chat/main`);
        await projectRow(page, "main").waitFor();
        await captureUiProof(suite, page, "01-main-ready.png");
        const startupRequests = await gateway.deferNext("chat.startup");
        await switchAgent(page, "writer");
        await gateway.waitForRequest("sessions.list", {
          match: { agentId: "writer", includeLastMessage: true },
        });
        await projectRow(page, "writer").waitFor();
        expect(await projectRow(page, "main").count()).toBe(0);
        await captureUiProof(suite, page, "02-writer-before-history.png");
        await gateway.waitForRequest("chat.startup", { after: startupRequests });
        await gateway.resolveDeferred("chat.startup");

        const mainQuery = { agentId: "main", includeLastMessage: true };
        await gateway.deferNext("sessions.list", mainQuery);
        await switchAgent(page, "main");
        await expect
          .poll(async () => (await gateway.getRequests("sessions.list", mainQuery)).length)
          .toBe(2);
        await projectRow(page, "main").waitFor();
        expect(await projectRow(page, "writer").count()).toBe(0);
        await captureUiProof(suite, page, "03-main-before-replacement.png");
        await gateway.resolveDeferred("sessions.list");
        await projectRow(page, "main").waitFor();
        await captureUiProof(suite, page, "04-main-reconciled.png");
      },
    );
  });
});
