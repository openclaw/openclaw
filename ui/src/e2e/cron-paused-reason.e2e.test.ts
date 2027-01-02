import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { operatorRefusalText } from "../../../src/gateway/operator-refusal.ts";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";
import {
  cronJob,
  cronSidebarFeatureMethods,
  openAutomation,
  singleJobRunHistoryResponses,
} from "./cron-fixtures.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Cron paused reason",
  startServerBeforeBrowser: true,
});
suite.define(() => {
  it.each(["unlinked", "linked"])("says why a %s automation waits", async (kind) => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), timezoneId: "UTC", locale: "en-US" },
      async ({ page }) => {
        const now = Date.parse("2026-11-04T12:10:00Z");
        await page.clock.setFixedTime(new Date(now));
        const error = operatorRefusalText("channel-access-ended", "run this automation");
        const job = cronJob("paused-proof", "Daily report", {
          configRevision: "paused-proof",
          ...(kind === "linked" ? { ownerProfileId: "person-sam" } : {}),
          state: {
            nextRunAtMs: now + 600_000,
            lastRunAtMs: now - 60_000,
            lastRunStatus: "error",
            lastError: error,
            consecutiveErrors: 1,
          },
        });
        await installMockGateway(page, {
          featureMethods: cronSidebarFeatureMethods,
          methodResponses: singleJobRunHistoryResponses(
            job,
            [{ ts: now - 60_000, jobId: job.id, action: "finished", status: "error", error }],
            "paused",
          ),
        });
        await page.goto(`${suite.server.baseUrl}cron`);
        await openAutomation(page, job.id);
        const main = page.locator("main");
        await expect
          .poll(() => main.textContent())
          .toContain("Waiting: the person who created this automation can’t message this bot.");
        await expect
          .poll(() => main.textContent())
          .toContain("Did not run: the person who created");
        expect(await main.textContent()).not.toMatch(/Unassigned no longer|send it again/u);
        writeFileSync(
          `${createControlUiE2eArtifactDir("cron-paused-reason")}/${kind}.png`,
          await page.screenshot({ animations: "disabled" }),
        );
      },
    );
  });
});
