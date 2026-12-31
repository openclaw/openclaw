import type { Page } from "playwright";
import { expect } from "vitest";
import type { CronJob, CronJobsListResult, CronRunsResult } from "../api/types.ts";
import type { MockGatewayControls } from "../test-helpers/control-ui-e2e-contract.ts";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e-defaults.ts";
import {
  cronJobsListResponse,
  cronListResponseFixture,
  createCronRunsResult as cronRuns,
} from "../test-helpers/cron.ts";

export { cronRuns };

export function cronJob(id: string, name: string, overrides: Partial<CronJob> = {}): CronJob {
  return {
    id,
    name,
    enabled: true,
    createdAtMs: 0,
    updatedAtMs: 0,
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "main",
    wakeMode: "next-heartbeat",
    payload: { kind: "systemEvent", text: "Synthetic automation" },
    state: {},
    ...overrides,
  };
}

export function cronList(
  jobs: CronJob[],
  snapshotRevision: string,
  pagination: Partial<Omit<CronJobsListResult, "jobs" | "snapshotRevision">> = {},
): CronJobsListResult {
  return cronJobsListResponse(jobs, { snapshotRevision, ...pagination });
}

export function singleJobRunHistoryResponses(
  job: CronJob,
  entries: CronRunsResult["entries"],
  snapshotRevision: string,
) {
  return {
    "cron.get": job,
    "cron.list": cronListResponseFixture(cronList([job], snapshotRevision)),
    "cron.runs": cronRuns(entries),
    "cron.status": { enabled: true, triggersEnabled: true, jobs: 1 },
  };
}

export const cronSidebarFeatureMethods = [...defaultControlUiFeatureMethods, "cron.list"];

export async function automationRow(page: Page, id: string) {
  const row = page.locator(`.sidebar-automations a[href*="?job=${encodeURIComponent(id)}"]`);
  const collapsed = page.locator(
    '.sidebar-automations .sidebar-session-group-toggle[aria-expanded="false"]',
  );
  await expect
    .poll(
      async () => {
        if (!(await row.isVisible()) && (await collapsed.count()) > 0) {
          await collapsed.first().click();
        }
        return row.isVisible();
      },
      { timeout: 10_000 },
    )
    .toBe(true);
  return row;
}

export async function openAutomation(page: Page, id: string) {
  const row = await automationRow(page, id);
  const name = (await row.locator(".sidebar-automations__name").textContent())?.trim();
  await row.click();
  await expect
    .poll(() => page.locator('.cron-page[data-panel-mode="job"] .cron-detail-title').textContent())
    .toBe(name);
  return row;
}

export async function editAutomation(page: Page, id: string) {
  const row = await openAutomation(page, id);
  await page.locator('[data-test-id="cron-edit"]').click();
  await page.locator("fieldset.cron-editor").waitFor();
  return row;
}

const SENTENCE_FREQUENCY: Record<string, string> = { at: "once", every: "every", cron: "custom" };

export async function chooseScheduleKind(page: Page, kind: "at" | "every" | "cron" | "event") {
  await page.locator('button:has([data-test-id="cron-schedule-frequency"])').click();
  await page
    .locator(`[data-test-id="cron-schedule-frequency-${SENTENCE_FREQUENCY[kind] ?? kind}"]`)
    .click();
}

export async function openAutomationActivity(page: Page) {
  await page.locator('.sidebar-automations a[href$="?activity"]').click();
  await page.locator('.cron-page[data-panel-mode="activity"]').waitFor({ state: "visible" });
}

export async function waitForAutomationRunHistory(
  page: Page,
  gateway: MockGatewayControls,
  scope: "all" | "job",
  jobId: string,
) {
  await expect
    .poll(async () =>
      (await gateway.getRequests("cron.runs")).some((request) => {
        const params = request.params as { scope?: string; id?: string };
        return params.scope === scope && (scope === "all" || params.id === jobId);
      }),
    )
    .toBe(true);
  const history = page.locator(scope === "all" ? ".cron-activity" : ".cron-history");
  await history.waitFor({ state: "visible" });
  return { history, runs: history.locator(".cron-run-entry") };
}

export async function openRunHistoryByAddress(page: Page, baseUrl: string) {
  await page.goto(`${baseUrl}cron?activity`);
  await page.locator('.cron-page[data-panel-mode="activity"]').waitFor({ state: "visible" });
}
