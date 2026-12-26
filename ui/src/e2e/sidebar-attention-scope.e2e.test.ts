import path from "node:path";
import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { cronJobsListResponse, cronListResponseFixture } from "../test-helpers/cron.ts";
import { setVisibility } from "./activity-assertions.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { runSidebarAttentionScopeFlow } from "./sidebar-attention-scope.e2e.test-support.ts";
import { sidebarCronJob } from "./sidebar-customization.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI automation indicator scope",
  startServerBeforeBrowser: true,
});

suite.define(() => {
  it("shows a failed automation after Inbox closes during suspension and the same Gateway resumes", async () => {
    await suite.withPage({ viewport: { width: 1180, height: 820 } }, async ({ page }) => {
      const match = { agentId: "main" };
      const gateway = await installMockGateway(page, {
        methodResponses: {
          "cron.list": cronListResponseFixture([
            {
              match,
              response: cronJobsListResponse(
                [sidebarCronJob({ id: "digest", agentId: "main", name: "Digest" })],
                { snapshotRevision: "failed" },
              ),
            },
            { response: cronJobsListResponse([], { snapshotRevision: "no-session-jobs" }) },
          ]),
        },
      });
      await page.goto(suite.server.baseUrl + "chat");
      await page.getByRole("textbox", { name: "Chat composer", exact: true }).waitFor();
      const dot = page.locator(".sidebar-rail .sidebar-automations__failed");
      await gateway.emitGatewayEvent("gateway.suspension", { phase: "draining" });
      await page.locator(".sidebar-issues-button").click();
      await page.locator("#sidebar-issues-panel").waitFor();
      await page.keyboard.press("Escape");
      await page.locator("#sidebar-issues-panel").waitFor({ state: "detached" });
      expect(await gateway.getRequests("cron.list", match)).toHaveLength(0);
      expect(await dot.count()).toBe(0);
      await gateway.emitGatewayEvent("gateway.suspension", { phase: "accepting" });
      await dot.waitFor();
      expect(await gateway.getRequests("cron.list", match)).toHaveLength(1);
      expect(await gateway.getRequests("connect")).toHaveLength(1);
    });
  });

  it("updates the Automations rail on return after a previously healthy job fails with Inbox closed", async () => {
    await suite.withPage({ viewport: { width: 1180, height: 820 } }, async ({ page }) => {
      const job = sidebarCronJob({
        id: "digest",
        agentId: "main",
        name: "Digest",
        state: { lastRunStatus: "ok" },
      });
      const match = { agentId: "main" };
      const gateway = await installMockGateway(page, {
        methodResponses: {
          "cron.list": cronListResponseFixture([
            { match, response: cronJobsListResponse([job], { snapshotRevision: "healthy" }) },
            { response: cronJobsListResponse([], { snapshotRevision: "no-session-jobs" }) },
          ]),
        },
      });
      await page.goto(suite.server.baseUrl + "chat");
      const inbox = page.locator(".sidebar-issues-button");
      const dot = page.locator(".sidebar-rail .sidebar-automations__failed");
      await inbox.waitFor();
      expect(await gateway.getRequests("cron.list", match)).toHaveLength(0);
      await inbox.click();
      await gateway.waitForRequest("cron.list", { match });
      await page.locator("#sidebar-issues-panel").waitFor();
      await page.keyboard.press("Escape");
      await page.locator("#sidebar-issues-panel").waitFor({ state: "detached" });
      expect(await dot.count()).toBe(0);
      const finish = (lastRunStatus: "ok" | "error", updatedAtMs: number) =>
        gateway.emitGatewayEvent("cron", {
          action: "finished",
          jobId: job.id,
          job: { ...job, updatedAtMs, state: { lastRunStatus } },
        });
      await setVisibility(page, "hidden");
      await finish("error", 1);
      await setVisibility(page, "visible");
      await dot.waitFor();
      await finish("ok", 2);
      await dot.waitFor({ state: "detached" });
      expect(await gateway.getRequests("cron.list", match)).toHaveLength(1);
    });
  });

  it("shows a delayed failure after Escape and refreshes the rail on a Chat agent switch", async () => {
    await suite.withPage({ viewport: { width: 1180, height: 820 } }, async ({ page }) => {
      const agents = ["main", "writer"];
      const gateway = await installMockGateway(page, {
        methodResponses: {
          "agents.list": {
            defaultId: "main",
            mainKey: "main",
            scope: "agent",
            agents: agents.map((id) => ({ id, name: id })),
          },
          "cron.list": cronListResponseFixture([
            ...agents.map((agentId) => ({
              match: { agentId },
              response: cronJobsListResponse([
                sidebarCronJob({ id: agentId + "-job", agentId, name: "Digest" }),
              ]),
            })),
            { response: cronJobsListResponse() },
          ]),
        },
      });
      await page.goto(suite.server.baseUrl + "chat");
      const inbox = page.locator(".sidebar-issues-button");
      const panel = page.locator("#sidebar-issues-panel");
      const dot = page.locator(".sidebar-rail .sidebar-automations__failed");
      await inbox.waitFor();
      const main = { agentId: "main" };
      const writer = { agentId: "writer" };
      expect(await gateway.deferNext("cron.list", main)).toBe(0);
      await inbox.click();
      await gateway.waitForRequest("cron.list", { match: main });
      await panel.waitFor();
      await page.keyboard.press("Escape");
      await panel.waitFor({ state: "detached" });
      expect(await dot.count()).toBe(0);
      await gateway.resolveDeferred("cron.list");
      await dot.waitFor();
      expect(await gateway.deferNext("cron.list", writer)).toBe(0);
      await page.getByRole("button", { name: /Switch agent/ }).click();
      await page.locator('.sidebar-agent-menu [data-value="agent:writer"]').click();
      await gateway.waitForRequest("cron.list", { match: writer });
      await dot.waitFor({ state: "detached" });
      await gateway.resolveDeferred("cron.list");
      await dot.waitFor();
      expect(await panel.count()).toBe(0);
      expect(await gateway.getRequests("cron.list", main)).toHaveLength(1);
      expect(await gateway.getRequests("cron.list", writer)).toHaveLength(1);
    });
  });

  it("scopes the automation indicator and keeps it through Inbox dismissal", async () => {
    await runSidebarAttentionScopeFlow({
      get artifactDir() {
        return path.join(suite.artifactDir, "automation-indicator-scope");
      },
      baseUrl: suite.server.baseUrl,
      browser: suite.browser,
      captureProof: false,
    });
  });
});
