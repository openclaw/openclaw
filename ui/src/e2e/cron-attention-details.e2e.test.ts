import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { navigationDrawerToggle } from "../test-helpers/control-ui-navigation.ts";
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

const proofWidths = [
  { name: "wide", viewport: desktop },
  { name: "narrow", viewport: { width: 400, height: 900 } },
] as const;
const recoveryLabel = "Reauthorization required";
const recoveryInstruction = "ask the agent there to save the tool permissions again";
const replacementInstruction = "recreate it in a new chat using your account";
const failureReason = "The automation has no recorded creator channel.";

suite.define(() => {
  it.each(proofWidths)(
    "shows creator recovery when saving alongside the Gateway warning at $name width",
    async ({ name, viewport }) => {
      await suite.withPage(
        { ...createControlUiE2eContextOptions(), viewport, colorScheme: "light" },
        async ({ page }) => {
          const job = cronJob("planting-notes", "Review the planting notes", {
            reauthorizationRequired: true,
            sessionTarget: "isolated",
            payload: { kind: "agentTurn", message: "Review the planting notes." },
          });
          const warning = "The selected delivery target is unavailable.";
          await page.clock.setFixedTime(startedAt + 60_000);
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
          await notice.waitFor({ state: "visible" });
          if (process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR) {
            const frame = await takeControlUiScreenshotFrame(page, notice, [notice], {
              elements: [notice],
              animations: "disabled",
            });
            writeFileSync(suite.artifactDir + `/saved-${name}.png`, frame.png);
            writeFileSync(
              suite.artifactDir + `/saved-${name}.bounds.json`,
              JSON.stringify(frame.elements[0]!.bounds),
            );
          }
          expect(await notice.textContent()).toContain(recoveryLabel);
          expect(await notice.textContent()).toContain(recoveryInstruction);
          expect(await notice.textContent()).toContain(replacementInstruction);
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth),
          ).toBeLessThanOrEqual(viewport.width);
        },
      );
    },
  );

  it.each(proofWidths)(
    "tracks creator recovery before a run, on reload, and after inventory refresh at $name width",
    async ({ name, viewport }) => {
      const job = cronJob("garden-reminder", "Check the garden", {
        configRevision: "garden-blocked",
        reauthorizationRequired: true,
        schedule: { kind: "at", at: new Date(startedAt).toISOString() },
        sessionTarget: "isolated",
        payload: { kind: "agentTurn", message: "Check the seed inventory." },
      });
      const ended: ReturnType<typeof cronJob> = {
        ...job,
        enabled: false,
        configRevision: "garden-ended",
        state: { oneShotEnded: true, lastRunAtMs: startedAt, lastRunStatus: "error" as const },
      };
      const artifactDir = process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR ? suite.artifactDir : undefined;
      const video = await suite.withPage(
        {
          ...createControlUiE2eContextOptions(),
          viewport,
          colorScheme: "light",
          recordVideo: artifactDir ? { dir: artifactDir + "/raw", size: viewport } : undefined,
        },
        async ({ page }) => {
          await page.clock.setFixedTime(startedAt + 60_000);
          const gateway = await installMockGateway(page, {
            featureMethods: cronSidebarFeatureMethods,
            methodResponses: singleJobRunHistoryResponses(job, [], "garden-before"),
          });
          await page.goto(suite.server.baseUrl + "cron?job=" + job.id);
          const header = page.locator(".cron-detail-header");
          const recovery = page.getByRole("status").filter({ hasText: recoveryLabel });
          await expect.poll(() => header.textContent()).toContain(job.name);
          const beforeRun = (await recovery.count()) ? await recovery.textContent() : "";
          expect(await page.locator(".cron-run-entry").count()).toBe(0);

          const endedResponses = singleJobRunHistoryResponses(
            ended,
            [
              {
                jobId: job.id,
                ts: startedAt,
                action: "finished",
                status: "error",
                error: failureReason,
                deliveryStatus: "not-requested",
              },
            ],
            "garden-history",
          );
          for (const [method, response] of Object.entries(endedResponses)) {
            await gateway.setMethodResponse(method, response);
          }
          await page.reload();
          const history = page.locator(".cron-run-entry").first();
          await expect.poll(() => history.textContent()).toContain(failureReason);
          expect(await header.textContent()).toContain("No next run scheduled");
          const afterReload = (await recovery.count()) ? await recovery.textContent() : "";
          if (artifactDir) {
            const surface = afterReload ? recovery : header;
            const frame = await takeControlUiScreenshotFrame(page, surface, [surface], {
              elements: [surface],
              animations: "disabled",
            });
            writeFileSync(artifactDir + `/ended-one-shot-${name}.png`, frame.png);
            writeFileSync(
              artifactDir + `/ended-one-shot-${name}.bounds.json`,
              JSON.stringify(frame.elements[0]!.bounds),
            );
          }
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth),
          ).toBeLessThanOrEqual(viewport.width);

          const drawerToggle = navigationDrawerToggle(page);
          if (name === "narrow") {
            if ((await drawerToggle.getAttribute("aria-expanded")) !== "true") {
              await drawerToggle.click();
            }
            await page.getByRole("dialog", { name: "Navigation" }).waitFor();
          }
          const sidebar = page.locator(".sidebar-automations");
          const historyGroup = sidebar.getByRole("button", { name: "History", exact: true });
          if ((await historyGroup.getAttribute("aria-expanded")) !== "true") {
            await historyGroup.click();
          }
          const row = sidebar.locator(
            `a.sidebar-automations__row[href$="?job=${encodeURIComponent(job.id)}"]`,
          );
          await row.waitFor({ state: "visible" });
          const byline = row.locator(".sidebar-automations__byline");
          const sidebarLabel = await byline.textContent();
          if (artifactDir) {
            const frame = await takeControlUiScreenshotFrame(page, row, [row], {
              animations: "disabled",
            });
            writeFileSync(artifactDir + `/sidebar-${name}.png`, frame.png);
          }
          expect(beforeRun).toContain(recoveryInstruction);
          expect(afterReload).toContain(recoveryInstruction);
          expect(afterReload).toContain(replacementInstruction);
          expect(sidebarLabel).toContain(recoveryLabel);

          const recovered = {
            ...ended,
            configRevision: "garden-authorized",
            reauthorizationRequired: false,
          };
          const detailReads = (await gateway.getRequests("cron.get")).length;
          const inventoryReads = (await gateway.getRequests("cron.list")).length;
          await gateway.setMethodResponse("cron.get", recovered);
          await gateway.setMethodResponse(
            "cron.list",
            cronListResponseFixture(cronList([recovered], "garden-recovered")),
          );
          await gateway.emitGatewayEvent("cron.inventory.changed", undefined);
          await expect
            .poll(async () => (await gateway.getRequests("cron.get")).length)
            .toBeGreaterThan(detailReads);
          await expect
            .poll(async () => (await gateway.getRequests("cron.list")).length)
            .toBeGreaterThan(inventoryReads);
          await expect.poll(() => byline.textContent()).not.toContain(recoveryLabel);
          expect(await row.textContent()).toContain(job.name);
          if (name === "narrow") {
            await page.keyboard.press("Escape");
            await expect.poll(() => drawerToggle.getAttribute("aria-expanded")).toBe("false");
            await expect
              .poll(() => drawerToggle.evaluate((element) => element === document.activeElement))
              .toBe(true);
          }
          await expect.poll(() => recovery.count()).toBe(0);
          expect(await history.textContent()).toContain(failureReason);
          expect(await gateway.getRequests("cron.run")).toHaveLength(0);
          expect(await gateway.getRequests("cron.update")).toHaveLength(0);
          if (artifactDir) {
            const frame = await takeControlUiScreenshotFrame(page, history, [history], {
              animations: "disabled",
            });
            writeFileSync(artifactDir + `/inventory-cleared-${name}.png`, frame.png);
          }
          return page.video();
        },
      );
      if (artifactDir && video) {
        await video.saveAs(artifactDir + `/reload-${name}.webm`);
      }
    },
  );

  it("shows saved-run tool approval refusals alongside the completed outcome", async () => {
    const refusal =
      "OpenClaw declined this request because saved automations cannot request interactive Codex plugin or app approval. Run the action in a chat to review it.";
    const job = cronJob("garden-calendar", "Review the garden calendar", {
      sessionTarget: "isolated",
      payload: { kind: "agentTurn", message: "Review the garden calendar." },
    });
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: desktop, colorScheme: "light" },
      async ({ page }) => {
        await page.clock.setFixedTime(startedAt + 60_000);
        await installMockGateway(page, {
          featureMethods: cronSidebarFeatureMethods,
          methodResponses: singleJobRunHistoryResponses(
            job,
            [
              {
                jobId: job.id,
                ts: startedAt,
                action: "finished",
                status: "ok",
                summary: "Reviewed the garden schedule.",
                diagnostics: {
                  entries: [{ ts: startedAt, source: "tool", severity: "warn", message: refusal }],
                },
                deliveryStatus: "not-requested",
              },
            ],
            "garden-tool-refusal",
          ),
        });
        await page.goto(suite.server.baseUrl + "cron?job=" + job.id + "&tab=history");
        const entry = page.locator(".cron-run-entry").first();
        await entry.waitFor({ state: "visible" });
        if (process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR) {
          const frame = await takeControlUiScreenshotFrame(page, entry, [entry], {
            elements: [entry],
            animations: "disabled",
          });
          writeFileSync(suite.artifactDir + "/tool-refusal.png", frame.png);
          writeFileSync(
            suite.artifactDir + "/tool-refusal.bounds.json",
            JSON.stringify(frame.elements[0]!.bounds),
          );
        }
        expect(await entry.textContent()).toContain("Reviewed the garden schedule.");
        expect(await entry.textContent()).toContain(refusal);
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
          await page.goto(suite.server.baseUrl + "cron?job=" + job.id);
          const attention = page.locator(".cron-failure-details");
          await attention.waitFor();
          expect(await page.locator("[data-test-id=cron-edit]").count()).toBe(1);
          const review = attention.locator("[data-test-id=cron-review-failed-run]");
          const toggle = attention.locator("[data-test-id=cron-failure-details-toggle]");
          const cause = attention.locator(".cron-error-details__text");
          const fitsViewport = () =>
            page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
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
