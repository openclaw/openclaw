import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import {
  createCronJob,
  compactCronJobFixture,
  createCronRunsResult,
  cronJobsListResponse,
} from "../test-helpers/cron.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { cronSidebarFeatureMethods, openAutomation } from "./cron-fixtures.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Independent automation pauses" });
suite.define(() => {
  it.each(["success", "failure", "failure-before-second-success"])(
    "keeps a different automation paused after %s",
    async (outcome) => {
      const jobs = [
        createCronJob("morning-brief", "Morning brief", {
          configRevision: "morning-v1",
          schedule: { kind: "cron", expr: "0 8 * * 1-5", tz: "UTC" },
          payload: {
            kind: "agentTurn",
            message: "Summarize the overnight support queue before the morning handoff.",
          },
        }),
        createCronJob("weekly-notes", "Weekly notes", {
          configRevision: "notes-v1",
          schedule: { kind: "cron", expr: "0 16 * * 5", tz: "UTC" },
          payload: {
            kind: "agentTurn",
            message:
              "Collect this week’s project decisions and list the items that still need an owner.",
          },
        }),
      ] as const;
      const [a, b] = jobs;
      const held = Promise.withResolvers<void>();
      const second = Promise.withResolvers<void>();
      const failureFirst = outcome === "failure-before-second-success";
      await suite.withPage(
        {
          viewport: { width: 390, height: 844 },
          isMobile: true,
          hasTouch: true,
          deviceScaleFactor: 1,
          locale: "en-US",
          timezoneId: "UTC",
          colorScheme: "light",
        },
        async ({ page }) => {
          const gateway = await installMockGateway(
            page,
            {
              featureMethods: cronSidebarFeatureMethods,
              methodResponses: {
                "cron.runs": createCronRunsResult([]),
                "cron.status": { enabled: true, jobs: jobs.length, triggersEnabled: true },
              },
            },
            {
              requestHandlers: {
                "cron.get": (p) => jobs.find((job) => isRecord(p) && job.id === p.id),
                "cron.list": (p) => {
                  const list = cronJobsListResponse([...jobs], {
                    snapshotRevision: jobs.map((j) => j.configRevision).join(":"),
                  });
                  return isRecord(p) && p.compact
                    ? { ...list, jobs: jobs.map(compactCronJobFixture) }
                    : list;
                },
                "cron.update": async (p) => {
                  const job = jobs.find((j) => isRecord(p) && j.id === p.id);
                  if (
                    !job ||
                    !isRecord(p) ||
                    p.expectedConfigRevision !== job.configRevision ||
                    !isRecord(p.patch) ||
                    p.patch.enabled !== false
                  ) {
                    throw new Error("Unexpected update");
                  }
                  if (job === a) {
                    await held.promise;
                    if (outcome !== "success") {
                      throw new Error("Pause was not saved");
                    }
                  }
                  if (job === b && failureFirst) {
                    await second.promise;
                  }
                  job.enabled = false;
                  job.configRevision = job.id + "-v2";
                  return job;
                },
              },
            },
          );
          try {
            await page.goto(suite.server.baseUrl + "automations?job=" + a.id);
            const toggle = page.locator('[data-test-id="cron-toggle-enabled"] input');
            const run = page.locator('[data-test-id="cron-run-now"]');
            const select = async (id: string) => {
              await page.getByRole("button", { name: "Expand sidebar" }).click();
              await openAutomation(page, id);
            };
            await toggle.tap();
            await gateway.waitForRequest("cron.update", { match: { id: a.id } });
            expect(await toggle.isChecked()).toBe(true);
            await toggle.press("Enter");
            expect(await run.isDisabled()).toBe(true);
            const bounds = (await run.boundingBox())!;
            await page.touchscreen.tap(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
            expect(await gateway.getRequests("cron.run")).toHaveLength(0);
            expect(await gateway.getRequests("cron.update", { id: a.id })).toHaveLength(1);
            await select(b.id);
            expect(await toggle.isEnabled()).toBe(true);
            await toggle.tap();
            const failure = page.getByText(/Morning brief: .*Pause was not saved/);
            if (failureFirst) {
              await gateway.waitForRequest("cron.update", { match: { id: b.id } });
              held.resolve();
              await failure.waitFor();
              expect(await toggle.isChecked()).toBe(true);
              second.resolve();
            }
            await expect.poll(() => toggle.getAttribute("aria-label")).toBe("Paused");
            if (failureFirst) {
              expect(await failure.isVisible()).toBe(true);
            }
            expect(await gateway.getRequests("cron.update", { id: b.id })).toHaveLength(1);
            await page.locator('[data-test-id="cron-edit"]').tap();
            await page.locator("fieldset.cron-editor").waitFor();
            expect(await page.locator("fieldset.cron-editor").isEnabled()).toBe(true);
            const prompt = page.locator("#cron-payload-text");
            const draft = "Include the Friday handoff in the notes.";
            await prompt.fill(draft);
            const statusReads = (await gateway.getRequests("cron.status")).length;
            expect(a.enabled).toBe(true);
            held.resolve();
            if (outcome !== "success") {
              await expect
                .poll(() => page.locator(".cron-page").textContent())
                .toContain("Morning brief: ");
            } else {
              await gateway.waitForRequest("cron.status", { after: statusReads });
            }
            expect(await prompt.inputValue()).toBe(draft);
            await page.locator('[data-test-id="cron-cancel"]').tap();
            await expect.poll(() => toggle.getAttribute("aria-label")).toBe("Paused");
            await page.reload();
            await expect.poll(() => toggle.getAttribute("aria-label")).toBe("Paused");
            expect(await page.locator(".cron-detail-title").textContent()).toBe(b.name);
            await select(a.id);
            expect(await toggle.isChecked()).toBe(outcome !== "success");
          } finally {
            held.resolve();
            second.resolve();
          }
        },
      );
    },
  );
});
