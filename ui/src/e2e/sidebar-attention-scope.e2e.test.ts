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
