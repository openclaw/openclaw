import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { cronListResponseFixture, createCronRunsResult } from "../test-helpers/cron.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";
import {
  cronJob,
  cronList,
  cronSidebarFeatureMethods,
  singleJobRunHistoryResponses,
} from "./cron-fixtures.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Automation attention arrival",
  startServerBeforeBrowser: true,
});
const startedAt = Date.UTC(2026, 9, 22, 23, 41, 34);
const failure =
  "The provider stopped returning output after downloading the current release checklist. Authentication completed, the checklist was read, and the request was accepted, but the final response never arrived. Some tool actions may already have completed; inspect the saved execution record before retrying to avoid repeating those actions.";
const diagnostic =
  "The request reached the provider, then exceeded the response deadline after 604 seconds. Delivery was not requested; no final answer was recorded. Trace: " +
  "providertrace".repeat(24);
const desktop = { width: 1280, height: 900 };

suite.define(() => {
  it("shows creator recovery when saving an automation alongside the gateway warning", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: desktop },
      async ({ page }) => {
        const job = cronJob("planting-notes", "Review the planting notes", {
          reauthorizationRequired: true,
          sessionTarget: "isolated",
          payload: { kind: "agentTurn", message: "Review the planting notes." },
        });
        const warning = "The selected delivery target is unavailable.";
        const gateway = await installMockGateway(page, {
          featureMethods: cronSidebarFeatureMethods,
          methodResponses: {
            ...singleJobRunHistoryResponses(job, [], "planting-notes"),
            "cron.add": { ...job, warning },
          },
        });
        await page.goto(suite.server.baseUrl + "cron?new");
        await page.locator("#cron-payload-text").fill("Review the planting notes.");
        await page.locator('[data-test-id="cron-submit"]').click();
        await gateway.waitForRequest("cron.add");
        const notice = page.getByRole("status").filter({ hasText: warning });
        await notice.waitFor();
        if (process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR) {
          const frame = await takeControlUiScreenshotFrame(page, notice, [notice], {
            animations: "disabled",
          });
          writeFileSync(suite.artifactDir + "/saved.png", frame.png);
        }
        expect(await notice.textContent()).toContain("Reauthorization required");
      },
    );
  });

  it("keeps creator recovery and the failed one-shot visible when an automation is reopened", async () => {
    const job = cronJob("garden-reminder", "Check the garden", {
      configRevision: "garden-blocked",
      enabled: false,
      reauthorizationRequired: true,
      schedule: { kind: "at", at: new Date(startedAt).toISOString() },
      sessionTarget: "isolated",
      payload: { kind: "agentTurn", message: "Check the seed inventory." },
      state: { oneShotEnded: true, lastRunAtMs: startedAt, lastRunStatus: "error" },
    });
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: desktop },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          featureMethods: cronSidebarFeatureMethods,
          methodResponses: singleJobRunHistoryResponses(
            job,
            [
              {
                jobId: job.id,
                ts: startedAt,
                action: "finished",
                status: "error",
                error: "The automation has no recorded creator channel.",
                deliveryStatus: "not-requested",
              },
            ],
            "garden-history",
          ),
        });
        await page.goto(suite.server.baseUrl + "cron?job=" + job.id);
        const header = page.locator(".cron-detail-header");
        await header.waitFor();
        await page.reload();
        const history = page.locator(".cron-run-entry").first();
        await history.waitFor();
        const sidebar = page.locator(".sidebar-automations");
        await sidebar.getByRole("button", { name: "History", exact: true }).click();
        const row = sidebar.locator(".sidebar-automations__row").filter({ hasText: job.name });
        if (process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR) {
          const frame = await takeControlUiScreenshotFrame(page, header, [header, row], {
            animations: "disabled",
          });
          writeFileSync(suite.artifactDir + "/ended-one-shot.png", frame.png);
        }
        expect(await header.textContent()).toContain("No next run scheduled");
        expect(await history.textContent()).toContain(
          "The automation has no recorded creator channel.",
        );
        expect(await row.textContent()).toContain("Reauthorization required");
        const recovery = page.getByRole("status").filter({ hasText: "Reauthorization required" });
        expect(await recovery.textContent()).toContain(
          "save this automation’s tool permissions again",
        );
        const recovered = {
          ...job,
          configRevision: "garden-authorized",
          reauthorizationRequired: false,
        };
        await gateway.setMethodResponse("cron.get", recovered);
        await gateway.setMethodResponse(
          "cron.list",
          cronListResponseFixture(cronList([recovered], "garden-recovered")),
        );
        await gateway.emitGatewayEvent("cron", { jobId: job.id, action: "updated" });
        await expect.poll(() => recovery.count()).toBe(0);
        await expect.poll(() => row.textContent()).not.toContain("Reauthorization required");
        expect(await history.textContent()).toContain(
          "The automation has no recorded creator channel.",
        );
      },
    );
  });

  it.each([
    { name: "desktop", viewport: desktop, colorScheme: "light" as const, maxHeight: 96 },
    { name: "dark", viewport: desktop, colorScheme: "dark" as const, maxHeight: 96 },
    {
      name: "phone",
      viewport: { width: 390, height: 844 },
      colorScheme: "light" as const,
      maxHeight: 140,
    },
  ])(
    "explains the failed run on arrival on $name",
    async ({ name, viewport, colorScheme, maxHeight }) => {
      await suite.withPage(
        { ...createControlUiE2eContextOptions(), viewport, colorScheme },
        async ({ page }) => {
          const job = cronJob("attention-example", "Finish the release checklist", {
            enabled: false,
            configRevision: "synthetic-attention",
            schedule: { kind: "at", at: new Date(startedAt).toISOString() },
            payload: {
              kind: "agentTurn",
              message:
                "Verify the existing release before continuing. Do not repeat completed actions.",
            },
            sessionTarget: "isolated",
            delivery: { mode: "none" },
            state: {
              lastRunAtMs: startedAt,
              lastRunStatus: "error",
              lastError: failure,
              lastDiagnosticSummary: diagnostic,
              lastDurationMs: 604282,
              autoDisabled: {
                reason: "consecutive-failures",
                atMs: startedAt + 604282,
                consecutiveErrors: 1,
              },
            },
          });
          const gateway = await installMockGateway(page, {
            methodResponses: {
              "cron.list": cronListResponseFixture(cronList([job], "attention-snapshot")),
              "cron.get": job,
              "cron.status": { enabled: true, jobs: 1, triggersEnabled: true },
              "cron.runs": createCronRunsResult(
                name === "phone"
                  ? []
                  : [
                      {
                        jobId: job.id,
                        jobName: job.name,
                        ts: startedAt + 604282,
                        action: "finished",
                        status: "error",
                        runId: "recorded-failure",
                        runAtMs: startedAt,
                        durationMs: 604282,
                        error: failure,
                        deliveryStatus: "not-requested",
                      },
                    ],
              ),
            },
          });
          // Same job-only deep link used by the session Details attention row.
          await page.goto(suite.server.baseUrl + "cron?job=" + job.id);
          // A failed automation opens on its prompt; the notice sits under it, above the history.
          const attention = page.locator(".cron-failure-details");
          await attention.waitFor();
          expect(await page.locator("[data-test-id=cron-edit]").count()).toBe(1);
          const review = attention.locator("[data-test-id=cron-review-failed-run]");
          const toggle = attention.locator("[data-test-id=cron-failure-details-toggle]");
          const cause = attention.locator(".cron-error-details__text");
          const fitsViewport = () =>
            page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
          // The raw cause stays collapsed until the reader asks for it.
          expect(await toggle.getAttribute("aria-expanded")).toBe("false");
          expect(await cause.count()).toBe(0);
          expect((await attention.boundingBox())?.height).toBeLessThan(maxHeight);
          expect(await fitsViewport()).toBe(true);
          await toggle.click();
          expect(await cause.textContent()).toContain(failure);
          expect(await cause.textContent()).toContain(diagnostic);
          expect(
            await cause.evaluate((element) => element.scrollWidth <= element.clientWidth),
          ).toBe(true);
          expect(await fitsViewport()).toBe(true);
          expect(await page.locator(".cron-detail-header").textContent()).not.toContain("Paused");
          await review.click();
          if (name === "phone") {
            // The run is no longer retained; the notice still carries the saved cause.
            expect(await page.locator(".cron-run-entry").count()).toBe(0);
          } else {
            expect(await page.locator(".cron-run-entry").first().textContent()).toContain(failure);
          }
          expect(await fitsViewport()).toBe(true);
          expect(await gateway.getRequests("cron.run")).toHaveLength(0);
          expect(await gateway.getRequests("cron.update")).toHaveLength(0);
        },
      );
    },
  );
});
