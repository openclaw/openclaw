import type { BrowserContextOptions, Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { createRequireRecord } from "../../../test/helpers/record.js";
import type { CronJob } from "../api/types.ts";
import {
  installMockGateway,
  type MockGatewayControls,
  type MockGatewayRequest,
} from "../test-helpers/control-ui-e2e.ts";
import { cronListResponseFixture } from "../test-helpers/cron.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import {
  cronSidebarFeatureMethods,
  openAutomation,
  openAutomationActivity,
  openRunHistoryByAddress,
} from "./cron-fixtures.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI cron mocked Gateway E2E",
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) =>
    `Playwright Chromium is not installed or cannot start at ${executablePath}. Run \`pnpm --dir ui exec playwright install --with-deps chromium\`, or set OPENCLAW_UI_E2E_ALLOW_MISSING_CHROMIUM=1 only when intentionally skipping this lane.`,
});

const contextOptions: BrowserContextOptions = {
  locale: "en-US",
  serviceWorkers: "block",
  viewport: { height: 900, width: 1_280 },
};

type GatewayScenario = NonNullable<Parameters<typeof installMockGateway>[1]>;

function installCronGateway(
  page: Page,
  responses: GatewayScenario["methodResponses"] = {},
  options: Omit<GatewayScenario, "methodResponses"> = {},
) {
  return installMockGateway(page, {
    featureMethods: cronSidebarFeatureMethods,
    ...options,
    methodResponses: {
      "cron.list": cronListResponse([]),
      "cron.runs": cronRunsResponse([]),
      "cron.status": { enabled: true, jobs: 0, nextWakeAtMs: null },
      ...responses,
    },
  });
}

function cronJob(
  id: string,
  name: string,
  schedule: CronJob["schedule"],
  state: CronJob["state"] = {},
): CronJob {
  return {
    id,
    configRevision: `config-revision-${id}`,
    name,
    enabled: true,
    createdAtMs: Date.parse("2026-05-29T08:00:00.000Z"),
    updatedAtMs: Date.parse("2026-05-29T08:05:00.000Z"),
    schedule,
    sessionTarget: "main",
    wakeMode: "next-heartbeat",
    payload: { kind: "systemEvent", text: `${name} fired` },
    state,
  };
}

const pageDefaults = { offset: 0, limit: 50, hasMore: false, nextOffset: null };

function cronListResponse(jobs: CronJob[], total = jobs.length) {
  return { jobs, snapshotRevision: "cron-filters-fixture", total, ...pageDefaults };
}

function cronRunsResponse(entries: unknown[], total = entries.length) {
  return { entries, total, ...pageDefaults };
}

function agentPayload(message: string, timeoutSeconds = 120): CronJob["payload"] {
  return { kind: "agentTurn", message, timeoutSeconds };
}

function run(ts: number, jobId: string, summary: string) {
  return { ts, jobId, status: "ok", summary };
}

async function pressKeys(page: Page, ...keys: string[]) {
  for (const key of keys) {
    await page.keyboard.press(key);
  }
}

const requireRecord = createRequireRecord("record", "expected-object-value");

const requestParams = (request: MockGatewayRequest) => requireRecord(request.params);

function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

async function expectCount(page: Page, selector: string, count: number) {
  await expect.poll(() => page.locator(selector).count()).toBe(count);
}

async function expectRunCount(page: Page, summary: string, count: number) {
  await expect
    .poll(() => page.locator(".cron-run-entry", { hasText: summary }).count())
    .toBe(count);
}

function containsAll(value: unknown, expected: string[]) {
  return Array.isArray(value) && expected.every((entry) => value.includes(entry));
}

const statuses = ["ok", "error", "skipped"];
const deliveryStatuses = ["delivered", "not-delivered", "unknown"];

async function expectRunRequest(
  gateway: MockGatewayControls,
  after: number,
  predicate: (params: Record<string, unknown>) => boolean,
) {
  await expect
    .poll(async () =>
      (await gateway.getRequests("cron.runs"))
        .slice(after)
        .some((request) => predicate(requestParams(request))),
    )
    .toBe(true);
}

async function dismissDropdownToNextTrigger(page: Page, trigger: Locator, nextTrigger: Locator) {
  await page.keyboard.press("Escape");
  expect(await trigger.evaluate((element) => element === document.activeElement)).toBe(true);
  expect(await trigger.getAttribute("aria-expanded")).toBe("false");
  await page.keyboard.press("Tab");
  await expect
    .poll(() => nextTrigger.evaluate((element) => element === document.activeElement))
    .toBe(true);
}

suite.define(() => {
  it("keeps read-only operators on Cron browse and history surfaces", async () => {
    const readOnlyJob = {
      ...cronJob(
        "read-only-job",
        "Read-only nightly digest",
        { kind: "cron", expr: "0 1 * * *", tz: "UTC" },
        { lastRunStatus: "ok", lastRunAtMs: Date.parse("2026-05-29T08:10:00.000Z") },
      ),
      description: "Explain the nightly digest without granting write access",
      payload: agentPayload("# Nightly digest"),
    };
    await suite.withPage(contextOptions, async ({ page }) => {
      const gateway = await installCronGateway(
        page,
        {
          "cron.list": cronListResponseFixture(cronListResponse([readOnlyJob])),
          "cron.get": readOnlyJob,
          "cron.runs": cronRunsResponse([
            {
              ...run(1, readOnlyJob.id, "Read-only history remains available"),
              jobName: readOnlyJob.name,
            },
          ]),
          "cron.status": { enabled: true, jobs: 1, nextWakeAtMs: null },
        },
        { operatorScopes: ["operator.read"] },
      );

      await page.goto(`${suite.server.baseUrl}cron`);
      await page.locator(".cron-overview-empty").waitFor();
      await expectCount(page, '[data-test-id="cron-new-task"]', 0);
      await expectCount(page, '.sidebar-automations a[href*="?new"]', 0);

      await openAutomation(page, readOnlyJob.id);
      await page.getByRole("note").filter({ hasText: "owner with automation access" }).waitFor();
      await expectCount(page, ".cron-job-menu", 0);
      expect(
        await page.locator('[data-test-id="cron-detail-description"]').textContent(),
      ).toContain(readOnlyJob.description);
      await expectCount(page, '[data-test-id="cron-run-now"]', 0);
      await expectCount(page, '[data-test-id="cron-submit"]', 0);
      await expectCount(page, ".cron-editor-actions", 0);

      await page.getByText("Read-only history remains available", { exact: true }).waitFor();
      await page.locator('[data-test-id="cron-edit"]').click();
      await page.locator("fieldset.cron-editor:disabled").waitFor();
      await page.getByText("Prompt preview", { exact: true }).click();
      await page
        .getByRole("region", { name: "Prompt preview" })
        .getByRole("heading", { name: "Nightly digest" })
        .waitFor();
      await expectCount(page, '[data-test-id="cron-submit"]', 0);

      const mutationMethods = new Set(["cron.add", "cron.remove", "cron.run", "cron.update"]);
      expect(
        (await gateway.getRequests()).filter((request) => mutationMethods.has(request.method)),
      ).toHaveLength(0);
    });
  });

  it("announces selected history filters and sends their Gateway request values", async () => {
    await suite.withPage(contextOptions, async ({ page }) => {
      const gateway = await installCronGateway(page, {
        "cron.runs": cronRunsResponse([
          {
            ts: 1,
            jobId: "filtered-job",
            status: "error",
            deliveryStatus: "delivered",
            summary: "Delivered failure",
          },
        ]),
      });

      await openRunHistoryByAddress(page, suite.server.baseUrl);

      const statusFilter = page.locator('[data-filter="status"]');
      const deliveryFilter = page.locator('[data-filter="delivery"]');
      const statusTrigger = statusFilter.locator(".cron-filter-dropdown__trigger");
      const deliveryTrigger = deliveryFilter.locator(".cron-filter-dropdown__trigger");
      await button(page, "Status All statuses").waitFor();
      await button(page, "Delivery All delivery").waitFor();

      const initialRequestCount = (await gateway.getRequests("cron.runs")).length;
      await statusTrigger.click();
      await statusFilter.locator('[data-value="option:error"]').click();
      await button(page, "Status Error").waitFor();
      await statusFilter.locator('[data-value="option:ok"]').click();
      await button(page, "Status Completed, Error").waitFor();
      expect(await statusTrigger.textContent()).toContain("Completed, Error");
      await statusFilter.locator('[data-value="option:skipped"]').click();
      await button(page, "Status Completed +2 (Completed, Error, and Skipped)").waitFor();
      expect(await statusTrigger.textContent()).toContain("Completed +2");
      await expectRunRequest(gateway, initialRequestCount, (params) =>
        containsAll(params.statuses, statuses),
      );

      const statusRequestCount = (await gateway.getRequests("cron.runs")).length;
      await deliveryTrigger.click();
      await deliveryFilter.locator('[data-value="option:delivered"]').click();
      await button(page, "Delivery Delivered").waitFor();
      await deliveryFilter.locator('[data-value="option:not-delivered"]').click();
      await button(page, "Delivery Delivered, Not delivered").waitFor();
      expect(await deliveryTrigger.textContent()).toContain("Delivered, Not delivered");
      await deliveryFilter.locator('[data-value="option:unknown"]').click();
      await button(page, "Delivery Delivered +2 (Delivered, Not delivered, and Unknown)").waitFor();
      expect(await deliveryTrigger.textContent()).toContain("Delivered +2");
      await expectRunRequest(
        gateway,
        statusRequestCount,
        (params) =>
          containsAll(params.statuses, statuses) &&
          containsAll(params.deliveryStatuses, deliveryStatuses),
      );

      const deliveryRequestCount = (await gateway.getRequests("cron.runs")).length;
      await deliveryFilter.locator('[data-value="command:clear"]').click();
      await button(page, "Delivery All delivery").waitFor();
      await expectRunRequest(
        gateway,
        deliveryRequestCount,
        (params) => containsAll(params.statuses, statuses) && !("deliveryStatuses" in params),
      );

      const clearedDeliveryRequestCount = (await gateway.getRequests("cron.runs")).length;
      await statusTrigger.click();
      await statusFilter.locator('[data-value="command:clear"]').click();
      await button(page, "Status All statuses").waitFor();
      await expectRunRequest(
        gateway,
        clearedDeliveryRequestCount,
        (params) => !("statuses" in params) && !("deliveryStatuses" in params),
      );
    });
  });

  it("localizes history filters and selects them using only native keyboard controls", async () => {
    await suite.withPage({ ...contextOptions, locale: "de-DE" }, async ({ page }) => {
      const gateway = await installCronGateway(page);

      await openRunHistoryByAddress(page, suite.server.baseUrl);
      await expect.poll(() => page.evaluate(() => document.documentElement.lang)).toBe("de");

      const statusFilter = page.locator('[data-filter="status"]');
      const deliveryFilter = page.locator('[data-filter="delivery"]');
      const statusTrigger = statusFilter.locator(".cron-filter-dropdown__trigger");
      const deliveryTrigger = deliveryFilter.locator(".cron-filter-dropdown__trigger");
      await button(page, "Status Alle Status").waitFor();
      await button(page, "Zustellung Alle Zustellungen").waitFor();

      await statusTrigger.focus();
      await page.keyboard.press("Enter");
      await expect.poll(() => statusFilter.locator(".oc-menu-item:focus").count()).toBe(1);
      await pressKeys(page, "ArrowDown", "Enter");
      await button(page, "Status Fehler").waitFor();
      await pressKeys(page, "Home", "Enter");
      await button(page, "Status Abgeschlossen, Fehler").waitFor();
      expect(await statusTrigger.textContent()).toContain("Abgeschlossen, Fehler");
      await pressKeys(page, "ArrowDown", "ArrowDown", "Enter");
      await button(
        page,
        "Status Abgeschlossen +2 (Abgeschlossen, Fehler und Übersprungen)",
      ).waitFor();
      expect(await statusTrigger.textContent()).toContain("Abgeschlossen +2");

      await dismissDropdownToNextTrigger(page, statusTrigger, deliveryTrigger);
      await page.keyboard.press("Enter");
      await expect.poll(() => deliveryFilter.locator(".oc-menu-item:focus").count()).toBe(1);
      await pressKeys(page, "Enter", "ArrowDown", "Enter");
      await button(page, "Zustellung Zugestellt, Nicht zugestellt").waitFor();
      expect(await deliveryTrigger.textContent()).toContain("Zugestellt, Nicht zugestellt");
      await pressKeys(page, "ArrowDown", "Enter");
      await button(
        page,
        "Zustellung Zugestellt +2 (Zugestellt, Nicht zugestellt und Unbekannt)",
      ).waitFor();
      expect(await deliveryTrigger.textContent()).toContain("Zugestellt +2");

      await expectRunRequest(
        gateway,
        0,
        (params) =>
          containsAll(params.statuses, statuses) &&
          containsAll(params.deliveryStatuses, deliveryStatuses),
      );
    });
  });

  it("keeps the newest visible overview when an older history search resolves last", async () => {
    await suite.withPage(contextOptions, async ({ page }) => {
      const gateway = await installCronGateway(page, {
        "cron.runs": cronRunsResponse([run(1, "initial-job", "Initial history")]),
      });

      await openRunHistoryByAddress(page, suite.server.baseUrl);
      await expectRunCount(page, "Initial history", 1);

      await gateway.deferNext("cron.runs");
      const search = page.locator(".cron-run-filter-search input");
      await search.fill("stale");
      await expectRunRequest(gateway, 0, (params) => params.query === "stale");

      await gateway.setMethodResponse(
        "cron.runs",
        cronRunsResponse([run(3, "fresh-job", "Newest matching history")]),
      );
      await search.fill("fresh");
      await expectRunCount(page, "Newest matching history", 1);

      await gateway.resolveDeferred(
        "cron.runs",
        cronRunsResponse([run(2, "stale-job", "Stale matching history")]),
      );

      await expectRunCount(page, "Newest matching history", 1);
      await expectRunCount(page, "Stale matching history", 0);
    });
  });

  it("keeps selected task history when a deferred overview refresh resolves last", async () => {
    const selectedJob = cronJob("selected-history-job", "Selected history task", {
      kind: "every",
      everyMs: 60_000,
    });
    await suite.withPage(contextOptions, async ({ page }) => {
      const gateway = await installCronGateway(page, {
        "cron.list": cronListResponseFixture(cronListResponse([selectedJob])),
        "cron.get": selectedJob,
        "cron.runs": {
          cases: [
            {
              match: { scope: "job", id: selectedJob.id },
              response: cronRunsResponse([run(2, selectedJob.id, "Selected task history")]),
            },
            {
              match: { scope: "all" },
              response: cronRunsResponse([run(1, "overview-job", "Overview history")]),
            },
          ],
        },
        "cron.status": { enabled: true, jobs: 1, nextWakeAtMs: null },
      });

      await page.goto(`${suite.server.baseUrl}cron`);
      await openAutomationActivity(page);
      await expectRunCount(page, "Overview history", 1);
      const previousHistoryRequestCount = (await gateway.getRequests("cron.runs")).length;
      await gateway.deferNext("cron.runs");
      await gateway.emitGatewayEvent("cron", {});
      await expect
        .poll(async () => (await gateway.getRequests("cron.runs")).length)
        .toBeGreaterThan(previousHistoryRequestCount);

      await openAutomation(page, selectedJob.id);
      await expectRunCount(page, "Selected task history", 1);

      await gateway.resolveDeferred(
        "cron.runs",
        cronRunsResponse([run(3, "overview-job", "Late overview history")]),
      );

      await expectRunCount(page, "Selected task history", 1);
      await expectRunCount(page, "Late overview history", 0);

      await page.locator('[data-test-id="cron-runs-filters-toggle"]').click();
      const statusTrigger = page.locator('[data-filter="status"] .cron-filter-dropdown__trigger');
      const deliveryTrigger = page.locator(
        '[data-filter="delivery"] .cron-filter-dropdown__trigger',
      );
      await statusTrigger.focus();
      await page.keyboard.press("Enter");
      await expectCount(page, '[data-filter="status"] .oc-menu-item:focus', 1);
      await dismissDropdownToNextTrigger(page, statusTrigger, deliveryTrigger);
    });
  });

  it("returns from Edit to the chosen automation’s history with Back", async () => {
    const job = cronJob("morning-digest", "Morning digest", { kind: "every", everyMs: 86_400_000 });
    await suite.withPage(contextOptions, async ({ page }) => {
      await installCronGateway(page, {
        "cron.list": cronListResponseFixture(cronListResponse([job])),
        "cron.get": job,
        "cron.runs": cronRunsResponse([run(1, job.id, "Morning report ready")]),
      });
      await page.goto(`${suite.server.baseUrl}cron`);
      await openAutomationActivity(page);
      await openAutomation(page, job.id);
      const historyUrl = page.url();
      await page.locator('[data-test-id="cron-edit"]').click();
      await page.locator("fieldset.cron-editor").waitFor();
      await page.goBack();
      await page.locator('.cron-page[data-view="detail"] .cron-run-entry__header').click();
      expect(page.url()).toBe(historyUrl);
      await page.goForward();
      await page.locator("fieldset.cron-editor").waitFor();
      await page.locator('[data-test-id="cron-cancel"]').click();
      await page.locator('.cron-page[data-view="detail"]').waitFor();
      expect(page.url()).toBe(historyUrl);
    });
  });

  it("creates an agent-turn job at the timeout floor", async () => {
    await suite.withPage(contextOptions, async ({ page }) => {
      const gateway = await installCronGateway(page, { "cron.add": { id: "new-job" } });
      await page.goto(`${suite.server.baseUrl}cron`);
      await page.locator('[data-test-id="cron-new-task"]').click();
      await page.locator("#cron-payload-text").fill("Summarize the inbox");
      await page.locator("details.cron-advanced > summary").click();
      await page.locator("#cron-timeout-seconds").fill("120");
      await page.locator('[data-test-id="cron-submit"]').click();
      const added = requestParams(await gateway.waitForRequest("cron.add"));
      expect(added).toMatchObject({ payload: agentPayload("Summarize the inbox") });
      expect(added).not.toHaveProperty("name");
    });
  });

  it.each([0, 30])(
    "native validity permits an unrelated edit with a saved %is timeout",
    async (timeoutSeconds) => {
      const existingJob = {
        ...cronJob("existing", "Existing task", { kind: "every", everyMs: 60_000 }),
        sessionTarget: "isolated",
        payload: agentPayload("Old prompt", timeoutSeconds),
      } satisfies CronJob;
      await suite.withPage(contextOptions, async ({ page }) => {
        const gateway = await installCronGateway(page, {
          "cron.update": existingJob,
          "cron.list": cronListResponseFixture(cronListResponse([existingJob])),
          "cron.get": existingJob,
        });
        await page.goto(`${suite.server.baseUrl}cron`);
        await openAutomation(page, existingJob.id);
        await page.locator('[data-test-id="cron-edit"]').click();
        await page.locator("details.cron-advanced > summary").click();
        const timeout = page.locator("#cron-timeout-seconds");
        expect(await timeout.inputValue()).toBe(String(timeoutSeconds));
        expect(await timeout.evaluate((el) => (el as HTMLInputElement).reportValidity())).toBe(
          true,
        );
        await timeout.fill("119");
        await expect.poll(() => timeout.getAttribute("aria-invalid")).toBe("true");
        await timeout.fill(String(timeoutSeconds));
        await expect.poll(() => timeout.getAttribute("aria-invalid")).toBe("false");
        await page.locator("#cron-payload-text").fill("Edited prompt");
        await page.locator('[data-test-id="cron-submit"]').click();
        const update = requestParams(await gateway.waitForRequest("cron.update"));
        expect(update).toMatchObject({
          id: existingJob.id,
          expectedConfigRevision: existingJob.configRevision,
          patch: { payload: { kind: "agentTurn", message: "Edited prompt" } },
        });
        expect(update).not.toHaveProperty("patch.payload.timeoutSeconds");
      });
    },
  );

  it("supports skip navigation", async () => {
    await suite.withPage(contextOptions, async ({ page }) => {
      await installCronGateway(page, {
        "cron.runs": { entries: [], total: 0, offset: 0, limit: 50, hasMore: false },
      });

      await page.goto(`${suite.server.baseUrl}cron`);
      await page.locator(".cron-overview-empty").waitFor();

      await page.keyboard.press("Tab");
      await expect
        .poll(() => page.evaluate(() => document.activeElement?.textContent?.trim()))
        .toBe("Skip to main content");
      await page.keyboard.press("Enter");
      await expect
        .poll(() => page.evaluate(() => document.activeElement?.id))
        .toBe("control-ui-main");
    });
  });

  it("opens run history when no saved automation shows in the sidebar", async () => {
    await suite.withPage(contextOptions, async ({ page }) => {
      await installCronGateway(page, {});

      await page.goto(`${suite.server.baseUrl}cron`);
      await page.locator(".cron-overview-empty").getByText("No automations yet").waitFor();
      await page.locator(".shell--nav-page-hidden").waitFor({ state: "attached" });
      expect(await page.locator(".sidebar-automations").isVisible()).toBe(false);
      await page.getByRole("link", { name: "All runs", exact: true }).click();
      await page.locator('.cron-page[data-panel-mode="activity"]').waitFor();
    });
  });
});
