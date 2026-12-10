import { expect, it } from "vitest";
import type { CronJob } from "../api/types.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e-defaults.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { cronListResponseFixture } from "../test-helpers/cron.ts";
import { agentRoster as createAgentRoster } from "./agent-roster.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";
import {
  cronJob,
  cronList,
  cronSidebarFeatureMethods,
  openAutomation,
  openAutomationActivity,
} from "./cron-fixtures.test-support.ts";
import { captureUiProof } from "./session-management.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI automation run feedback ownership",
  startServerBeforeBrowser: true,
});

function job(id: string, name: string) {
  return cronJob(id, name, {
    configRevision: `synthetic-${id}`,
    payload: { kind: "systemEvent", text: "Synthetic run feedback check" },
  });
}

function cronResponses(jobs: CronJob[]) {
  return {
    "cron.list": cronListResponseFixture(cronList(jobs, `run-feedback-${jobs.length}`)),
    "cron.get": { cases: jobs.map((entry) => ({ match: { id: entry.id }, response: entry })) },
    "cron.runs": { entries: [], total: 0, offset: 0, limit: 50, hasMore: false },
    "cron.status": { enabled: true, jobs: jobs.length, triggersEnabled: true },
  };
}

suite.define(() => {
  it("names held targets in the agent inventory without reading sessions per job", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const jobs = Array.from({ length: 50 }, (_, index) =>
        cronJob(`garden-${index}`, `Garden automation ${index}`, {
          agentId: "main",
          sessionTarget: `session:agent:main:dashboard:garden-${index}`,
          payload: { kind: "agentTurn", message: "Check the garden inventory." },
        }),
      );
      const sessions = jobs
        .slice(0, 25)
        .map((_, index) =>
          createControlUiSessionRow(
            `agent:main:dashboard:garden-${index}`,
            `Garden plan ${index}`,
            Date.now() - index,
          ),
        );
      const gateway = await installMockGateway(page, {
        featureMethods: [...cronSidebarFeatureMethods, "cron.status", "sessions.describe"],
        sessions,
        methodResponses: {
          ...cronResponses(jobs),
          "agents.list": createAgentRoster({ main: "Main agent" }, "main", "agent"),
        },
      });
      await page.goto(suite.server.baseUrl + "settings/agents/main/cron");
      await expect
        .poll(() =>
          evaluateControlUiContext(page, (app) => app.sessions.state.result?.sessions.length),
        )
        .toBe(25);
      const rows = page
        .locator("#agent-panel .settings-row")
        .filter({ hasText: "Garden automation" });
      await expect.poll(() => rows.count()).toBe(50);
      await captureUiProof(suite, page, "agent-automations.png");
      await expect
        .poll(async () => {
          const descriptions = await rows.allTextContents();
          return {
            names: descriptions.filter((text) => text.includes("Garden plan ")).length,
            keys: descriptions.filter((text) =>
              text.includes("session:agent:main:dashboard:garden-"),
            ).length,
          };
        })
        .toEqual({ names: 25, keys: 25 });
      expect(await gateway.getRequests("sessions.describe")).toHaveLength(0);
      expect(await gateway.getRequests("sessions.list")).toHaveLength(1);
    });
  });

  it.each([
    { reason: "queued", selection: "same" },
    { reason: "error", selection: "other" },
    { reason: "queued", selection: "activity" },
    { reason: "error", selection: "activity" },
    { reason: "validation", selection: "same" },
  ])("attributes $reason feedback with $selection selection", async ({ reason, selection }) => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const alpha = job("feedback-alpha", "Alpha synthetic automation");
      const beta = job("feedback-beta", "Beta synthetic automation");
      const selected = selection === "same" ? alpha : beta;
      const gateway = await installMockGateway(page, {
        featureMethods: cronSidebarFeatureMethods,
        methodResponses: cronResponses([alpha, beta]),
      });
      const message =
        reason === "queued"
          ? "Run queued. Run ID: synthetic-run-alpha"
          : "Synthetic run request unavailable";
      const role = reason === "queued" ? "status" : "alert";
      await page.goto(suite.server.baseUrl + "cron");
      await openAutomation(page, alpha.id);
      await gateway.deferNext("cron.run", { id: alpha.id, mode: "force" });
      const selectedRun = page.locator('[data-test-id="cron-run-now"]');
      await selectedRun.click();
      expect((await gateway.waitForRequest("cron.run")).params).toMatchObject({
        id: alpha.id,
        mode: "force",
      });
      if (selection === "activity") {
        await openAutomationActivity(page);
      } else {
        if (selection === "other") {
          await openAutomation(page, selected.id);
        }
        await expect.poll(() => selectedRun.isEnabled()).toBe(false);
        expect(await page.locator(".callout.danger").count()).toBe(0);
      }
      if (reason !== "queued") {
        await gateway.rejectDeferred("cron.run", {
          code: reason === "validation" ? "INVALID_REQUEST" : "UNAVAILABLE",
          message,
        });
      } else {
        await gateway.resolveDeferred("cron.run", {
          ok: true,
          enqueued: true,
          runId: "synthetic-run-alpha",
        });
      }
      if (selection !== "activity") {
        await expect.poll(() => selectedRun.isEnabled()).toBe(true);
        expect(await page.locator(".cron-detail-title").textContent()).toContain(selected.name);
      } else {
        expect(await page.locator('[data-panel-mode="activity"]').count()).toBe(1);
      }
      await expect
        .poll(() => page.getByRole(role).filter({ hasText: message }).allTextContents())
        .toEqual([selection === "same" ? message : alpha.name + ": " + message]);
      expect(await page.locator(".callout.danger").count()).toBe(reason === "validation" ? 1 : 0);
      const toast = page.locator(".app-toast--error").filter({ hasText: message });
      expect(await toast.count()).toBe(reason === "error" ? 1 : 0);
      expect(await toast.getByRole("button", { name: "Details" }).count()).toBe(0);
      if (reason === "error") {
        await captureUiProof(suite, page, `run-error-${selection}.png`);
      }
      expect(await gateway.getRequests("cron.run")).toHaveLength(1);
    });
  });

  it("clears the run notice when the route search changes", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const alpha = job("feedback-alpha", "Alpha synthetic automation");
      await installMockGateway(page, {
        featureMethods: cronSidebarFeatureMethods,
        methodResponses: {
          ...cronResponses([alpha]),
          "cron.run": { ok: true, enqueued: true, runId: "synthetic-run-alpha" },
        },
      });
      await page.goto(`${suite.server.baseUrl}cron`);
      await openAutomation(page, alpha.id);
      await page.locator('[data-test-id="cron-run-now"]').click();
      const notice = page.getByRole("status").filter({ hasText: "Run queued" });
      await expect.poll(() => notice.count()).toBe(1);
      await page.evaluate((url) => {
        history.pushState(null, "", url);
        window.dispatchEvent(new PopStateEvent("popstate"));
      }, `${suite.server.baseUrl}cron?from=synthetic-link`);
      // A search without a job target keeps the open editor but retires its action feedback.
      await expect.poll(() => notice.count()).toBe(0);
      expect(await page.locator(".cron-detail-title").textContent()).toContain(alpha.name);
    });
  });

  it("announces a queued Run now on the agent Automations panel as status", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const alpha = { ...job("feedback-alpha", "Alpha synthetic automation"), agentId: "main" };
      const gateway = await installMockGateway(page, {
        // The agent panel gates its automation reads and Run now on the advertised methods.
        featureMethods: [...defaultControlUiFeatureMethods, "cron.list", "cron.status", "cron.run"],
        methodResponses: {
          "agents.list": createAgentRoster({ main: "Main agent" }, "main", "agent"),
          "cron.list": cronResponses([alpha])["cron.list"],
          "cron.status": { enabled: true, jobs: 1, triggersEnabled: true },
          "cron.run": { ok: true, enqueued: true, runId: "synthetic-run-alpha" },
        },
      });
      await page.goto(`${suite.server.baseUrl}settings/agents/main/cron`);
      const row = page.locator(".settings-row").filter({ hasText: alpha.name });
      await row.getByRole("button", { name: "Run now" }).click();
      await gateway.waitForRequest("cron.run");
      await expect
        .poll(() => page.getByRole("status").filter({ hasText: "Run queued" }).allTextContents())
        .toEqual([`${alpha.name}: Run queued. Run ID: synthetic-run-alpha`]);
      expect(await page.locator("#agent-panel .callout.danger").count()).toBe(0);
    });
  });
});
