import type { Page } from "playwright";
import { expect, it } from "vitest";
import { systemInfo } from "../pages/systems/systems.test-support.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e-session-urls.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { composer, sendMessage } from "./chat-flow-fixtures.test-support.ts";
import {
  captureSidebarUiProof,
  createSidebarCustomizationSuite,
} from "./sidebar-customization.test-support.ts";

const suite = createSidebarCustomizationSuite("Gateway health in the Inbox");
const nodeInfo = { ...systemInfo, runtime: "node", nodeVersion: "v26.15.0" };
const scopes = ["operator.admin", "operator.read", "operator.write"];
const featureMethods = [
  ...defaultControlUiFeatureMethods,
  "openclaw.chat",
  "openclaw.chat.history",
];
const nodeAlert = (page: Page) =>
  page.locator('#sidebar-issues-panel [data-attention-kind="nodeSecurity"]');
const inbox = (page: Page) => page.locator(".sidebar-issues-button:visible");

async function openInbox(page: Page) {
  await inbox(page).click();
}

suite.define(() => {
  it.each([
    { width: 1280, action: "Investigate", instruction: "only read-only checks" },
    { width: 400, action: "Plan a fix", instruction: "Stop at the plan" },
  ])(
    "opens a regular chat with an unsent draft for $action",
    async ({ width, action, instruction }) => {
      await suite.withPage(
        { viewport: { width, height: 820 }, reducedMotion: "reduce" },
        async ({ page }) => {
          const agentId = "maintenance";
          const key = "agent:maintenance:health-check";
          const gateway = await installMockGateway(page, {
            defaultAgentId: agentId,
            assistantAgentId: agentId,
            assistantName: "Maintenance",
            sessionKey: "agent:maintenance:main",
            operatorScopes: scopes,
            featureMethods,
            methodResponses: {
              "sessions.create": { key },
              "system.info": nodeInfo,
            },
          });
          await page.goto(suite.server.baseUrl + "activity");
          if (width === 400) {
            await page.getByRole("button", { name: "Expand sidebar" }).click();
          }
          await gateway.waitForRequest("system.info");
          await openInbox(page);
          const alert = nodeAlert(page);
          await alert.locator("summary").click();
          expect(await alert.textContent()).toContain("Recommended 26.15.1+");
          expect(await gateway.getRequests("sessions.create")).toHaveLength(0);

          await alert.getByRole("button", { name: action }).click();
          await page.waitForURL(controlUiSessionUrl(suite.server.baseUrl, key));
          const draft = composer(page);
          await draft.waitFor();
          await expect.poll(() => draft.inputValue()).toContain(instruction);
          expect(await draft.inputValue()).toContain("Gateway Node.js security patch");
          expect(await draft.inputValue()).toContain("v26.15.0");
          expect(await draft.isEditable()).toBe(true);
          expect(
            (await gateway.getRequests("sessions.create")).map(({ params }) => params),
          ).toEqual([{ agentId }]);
          expect(await gateway.getRequests("openclaw.chat")).toHaveLength(0);
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          expect(await gateway.getRequests("update.run")).toHaveLength(0);
          await captureSidebarUiProof(suite, page, `after-${width}.png`);

          const edited = `${await draft.inputValue()}\nPlease start with a summary.`;
          await sendMessage(page, edited);
          expect((await gateway.waitForRequest("chat.send")).params).toMatchObject({
            sessionKey: key,
            message: edited,
          });
          expect(await gateway.getRequests("openclaw.chat")).toHaveLength(0);
        },
      );
    },
  );

  it("keeps the alert visible without regular session creation", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 820 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        operatorScopes: scopes,
        featureMethods: featureMethods.filter((method) => method !== "sessions.create"),
        methodResponses: { "system.info": nodeInfo },
      });
      await page.goto(suite.server.baseUrl + "activity");
      await gateway.waitForRequest("system.info");
      await openInbox(page);
      const alert = nodeAlert(page);
      await alert.locator("summary").click();
      expect(await alert.textContent()).toContain("Recommended 26.15.1+");
      expect(await alert.getByRole("button", { name: "Investigate" }).count()).toBe(0);
      expect(await alert.getByRole("button", { name: "Plan a fix" }).count()).toBe(0);
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
      expect(await gateway.getRequests("openclaw.chat")).toHaveLength(0);
    });
  });

  it("does not open a draft after the alert recovers during session creation", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 820 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        operatorScopes: scopes,
        featureMethods,
        methodResponses: { "system.info": nodeInfo },
        deferredMethods: ["sessions.create"],
      });
      await page.goto(suite.server.baseUrl + "activity");
      await gateway.waitForRequest("system.info");
      await openInbox(page);
      const alert = nodeAlert(page);
      await alert.locator("summary").click();
      const plugin = page.locator('#sidebar-issues-panel [data-attention-kind="pluginHealth"]');
      const health = {
        ok: true,
        ts: Date.now(),
        durationMs: 1,
        channels: {},
        channelOrder: [],
        channelLabels: {},
      };
      await gateway.emitGatewayEvent("health", {
        ...health,
        plugins: { errors: [{ id: "example-plugin", error: "Private fixture diagnostics" }] },
      });
      await plugin.locator("summary").click();
      await plugin.getByRole("button", { name: "Investigate" }).click();
      await gateway.waitForRequest("sessions.create");
      await gateway.emitGatewayEvent("health", {
        ...health,
        ts: health.ts + 1,
        plugins: { errors: [], unavailable: [] },
      });
      await expect.poll(() => inbox(page).getAttribute("aria-label")).toBe("1 notification");

      const key = "agent:main:recovered-alert";
      await gateway.resolveDeferred("sessions.create", { key });
      await expect.poll(() => gateway.getSessionRow(key)).toMatchObject({ key });
      expect(new URL(page.url()).pathname).toBe("/activity");
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      expect(await gateway.getRequests("openclaw.chat")).toHaveLength(0);
    });
  });

  it("does not detect or expose Gateway health for non-admin operators", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 820 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        operatorScopes: ["operator.read", "operator.write"],
        featureMethods,
        methodResponses: { "system.info": nodeInfo },
      });
      await page.goto(suite.server.baseUrl + "activity");
      await openInbox(page);
      await page.locator("#sidebar-issues-panel").waitFor();
      expect(await nodeAlert(page).count()).toBe(0);
      expect(await gateway.getRequests("system.info")).toHaveLength(0);
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
    });
  });
});
