import type { Locator } from "playwright";
import { expect, it } from "vitest";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { installMockGateway, waitForConfirmModal } from "../test-helpers/control-ui-e2e.ts";
import { cronListResponseFixture } from "../test-helpers/cron.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";
import {
  automationRow,
  cronJob,
  cronList,
  cronSidebarFeatureMethods,
  openAutomation,
} from "./cron-fixtures.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI cron removal mocked Gateway E2E",
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) =>
    `Playwright Chromium is not installed or cannot start at ${executablePath}.`,
});
const displayedName = "Weekday release readiness digest";
const job = cronJob("weekday-release", "release-readiness-v2", { displayName: displayedName });
const nameOnlyJob = cronJob("nightly-digest", "Nightly digest");
async function chooseRemove(detail: Locator, name: string) {
  const page = detail.page();
  await detail
    .getByRole("button", { name: `More actions for ${name}`, exact: true })
    .press("Enter");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
}
suite.define(() => {
  it("names the automation in the confirmation and rejects a decision captured before reconnect", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const gateway = await installMockGateway(page, {
        featureMethods: cronSidebarFeatureMethods,
        methodResponses: {
          "cron.list": cronListResponseFixture(cronList([job, nameOnlyJob], "cron-remove-present")),
          "cron.get": {
            cases: [
              { match: { id: job.id }, response: job },
              { match: { id: nameOnlyJob.id }, response: nameOnlyJob },
            ],
          },
          "cron.runs": { entries: [], total: 0, offset: 0, limit: 50, hasMore: false },
          "cron.status": { enabled: true, jobs: 2, nextWakeAtMs: null },
        },
      });
      const response = await page.goto(`${suite.server.baseUrl}automations`);
      expect(response?.status()).toBe(200);
      const detail = page.locator('.cron-page[data-panel-mode="job"]');
      const heading = detail.getByRole("heading", { level: 1 });
      await openAutomation(page, nameOnlyJob.id);
      await chooseRemove(detail, nameOnlyJob.name);
      const nameOnly = await waitForConfirmModal(page);
      expect(await nameOnly.locator("dialog").getAttribute("aria-label")).toBe(
        "Delete “Nightly digest”?",
      );
      await nameOnly.getByRole("button", { name: "Cancel" }).click();
      await nameOnly.waitFor({ state: "detached" });
      const row = await automationRow(page, job.id);
      await row.click();
      await expect.poll(() => heading.textContent()).toBe(displayedName);
      await chooseRemove(detail, displayedName);
      const cancelled = await waitForConfirmModal(page);
      expect(await cancelled.locator("dialog").getAttribute("aria-label")).toBe(
        "Delete “Weekday release readiness digest”?",
      );
      await expect(cancelled.textContent()).resolves.toContain(
        "This deletes the automation and stops future activity. This can’t be undone.",
      );
      expect(await cancelled.getByRole("checkbox").count()).toBe(0);
      await expect.poll(async () => gateway.getRequests("cron.remove")).toHaveLength(0);
      await cancelled.getByRole("button", { name: "Cancel" }).click();
      await expect.poll(async () => gateway.getRequests("cron.remove")).toHaveLength(0);
      await detail.waitFor({ state: "visible" });
      await expect.poll(() => heading.textContent()).toBe(displayedName);
      await chooseRemove(detail, displayedName);
      const stale = await waitForConfirmModal(page);
      const socketCount = await gateway.getSocketCount();
      await gateway.closeLatest(1012, "Reconnect during automation removal confirmation");
      await expect.poll(() => gateway.getSocketCount()).toBeGreaterThan(socketCount);
      await stale.getByRole("button", { name: "Delete" }).click();
      await expect.poll(async () => gateway.getRequests("cron.remove")).toHaveLength(0);
      await waitForControlUiGatewayReady(page);
      await detail.waitFor({ state: "visible", timeout: 10_000 });
      expect(await heading.textContent()).toBe(displayedName);
      await chooseRemove(detail, displayedName);
      const stable = await waitForConfirmModal(page);
      const remove = stable.getByRole("button", { name: "Delete" });
      await expect.poll(() => remove.getAttribute("class")).toContain("danger");
      await gateway.setMethodResponse(
        "cron.list",
        cronListResponseFixture(cronList([nameOnlyJob], "cron-remove-deleted")),
      );
      await remove.press("Enter");
      await expect.poll(async () => gateway.getRequests("cron.remove")).toHaveLength(1);
      expect((await gateway.getRequests("cron.remove"))[0]?.params).toEqual({ id: job.id });
      await detail.waitFor({ state: "detached" });
      await expect.poll(() => new URL(page.url()).search).toBe("");
      // The Gateway announces the removal; the sidebar list follows it.
      await gateway.emitGatewayEvent("cron.inventory.changed", undefined);
      await expect.poll(() => row.count()).toBe(0);
    });
  });
});
