import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import { installMockGateway, waitForConfirmModal } from "../test-helpers/control-ui-e2e.ts";
import { navigationDrawerToggle } from "../test-helpers/control-ui-navigation.ts";
import { cronJobsListResponse, cronListResponseFixture } from "../test-helpers/cron.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import {
  automationRow,
  cronJob,
  cronSidebarFeatureMethods,
  singleJobRunHistoryResponses,
} from "./cron-fixtures.test-support.ts";
import { waitForMobileSidebarDrawerOpen } from "./session-management.test-support.ts";
import { captureSidebarUiProof } from "./sidebar-customization.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Automation sidebar actions" });
suite.define(() => {
  it.each([false, true])("opens actions for a listed automation (touch=%s)", async (touch) => {
    await suite.withPage(
      {
        viewport: touch ? { width: 390, height: 844 } : { width: 1280, height: 800 },
        hasTouch: touch,
        isMobile: touch,
        reducedMotion: "reduce",
        locale: "en-US",
      },
      async ({ page }) => {
        const job = cronJob("release-notes", "Review release notes", {
          configRevision: "release-1",
        });
        const gateway = await installMockGateway(page, {
          featureMethods: [
            ...cronSidebarFeatureMethods,
            "cron.get",
            "cron.update",
            "cron.remove",
            "cron.run",
            "cron.status",
            "cron.runs",
          ],
          methodResponses: {
            ...singleJobRunHistoryResponses(job, [], "initial"),
            "cron.run": { ok: true, enqueued: true, runId: "sample-run" },
          },
        });
        await page.goto(suite.server.baseUrl + "automations?activity");
        if (touch) {
          await navigationDrawerToggle(page).click();
          await waitForMobileSidebarDrawerOpen(page);
        }
        const row = await automationRow(page, job.id);
        if (touch) {
          const bounds = await row.boundingBox();
          if (!bounds) {
            throw new Error("Automation row is not visible");
          }
          const cdp = await page.context().newCDPSession(page);
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchStart",
            touchPoints: [{ x: bounds.x + 16, y: bounds.y + bounds.height / 2 }],
          });
          await delay(850);
          await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          await cdp.detach();
        } else {
          await row.click({ button: "right" });
        }
        await captureSidebarUiProof(suite, page, touch ? "mobile.png" : "desktop.png");
        await page
          .getByRole("menuitem", { name: "Run now", exact: true })
          .waitFor({ timeout: 3000 });
        const action = (name: string) => page.getByRole("menuitem", { name, exact: true });
        await action("Run now").click();
        await expect
          .poll(() => gateway.getRequests("cron.run"))
          .toMatchObject([{ params: { id: job.id, mode: "force" } }]);
        expect(new URL(page.url()).searchParams.has("activity")).toBe(true);
        if (touch) {
          return;
        }
        const other = cronJob("digest", "Weekly digest", { configRevision: "digest-1" });
        const list = (enabled: boolean) =>
          cronListResponseFixture(cronJobsListResponse([other, { ...job, enabled }]));
        await gateway.setMethodResponse("cron.list", list(true));
        await gateway.emitGatewayEvent("cron.inventory.changed", {});
        await gateway.setMethodResponse("cron.get", other);
        await (await automationRow(page, other.id)).click();
        await page.getByRole("heading", { name: other.name, exact: true }).waitFor();
        await gateway.setMethodResponse("cron.get", job);
        await row.press("Shift+F10");
        await action("Disable").click();
        await expect
          .poll(() => gateway.getRequests("cron.update"))
          .toMatchObject([
            {
              params: {
                id: job.id,
                expectedConfigRevision: "release-1",
                patch: { enabled: false },
              },
            },
          ]);
        await gateway.setMethodResponse("cron.get", { ...job, enabled: false });
        await gateway.setMethodResponse("cron.list", list(false));
        await gateway.emitGatewayEvent("cron.inventory.changed", {});
        const pausedGroup = page.getByRole("group", { name: "Paused", exact: true });
        await pausedGroup.getByRole("button", { name: "Paused", expanded: false }).click();
        await pausedGroup.getByRole("link", { name: new RegExp(job.name) }).press("ContextMenu");
        await action("Enable").waitFor();
        await action("Delete").click();
        const cancel = await waitForConfirmModal(page);
        expect(await cancel.textContent()).toContain(job.name);
        await cancel.getByRole("button", { name: "Cancel", exact: true }).click();
        expect(await gateway.getRequests("cron.remove")).toHaveLength(0);
        await (await automationRow(page, job.id)).hover();
        await page
          .getByRole("button", { name: "More actions for " + job.name, exact: true })
          .click();
        await action("Delete").click();
        await (
          await waitForConfirmModal(page)
        )
          .getByRole("button", { name: "Delete", exact: true })
          .click();
        await expect
          .poll(() => gateway.getRequests("cron.remove"))
          .toMatchObject([{ params: { id: job.id } }]);
        expect(new URL(page.url()).searchParams.get("job")).toBe(other.id);
      },
    );
  });
  it.each([false, true])("reveals row actions for the active input (touch=%s)", async (touch) => {
    const job = cronJob("release-notes", "Review release notes", { configRevision: "release-1" });
    await suite.withPage(
      {
        viewport: touch ? { width: 390, height: 844 } : { width: 1280, height: 800 },
        hasTouch: touch,
        isMobile: touch,
        reducedMotion: "reduce",
      },
      async ({ page }) => {
        await installMockGateway(page, {
          featureMethods: cronSidebarFeatureMethods,
          methodResponses: singleJobRunHistoryResponses(job, [], "initial"),
        });
        await page.goto(suite.server.baseUrl + "automations?job=" + job.id);
        if (touch) {
          await navigationDrawerToggle(page).tap();
          await waitForMobileSidebarDrawerOpen(page);
        }
        const row = await automationRow(page, job.id);
        const more = page
          .getByRole("group", { name: "Active", exact: true })
          .getByRole("button", { name: "More actions for " + job.name, exact: true });
        const opacity = () => more.evaluate((el) => getComputedStyle(el).opacity);
        const run = page.getByRole("menuitem", { name: "Run now", exact: true });
        if (touch) {
          await expect.poll(opacity).toBe("1");
          await captureSidebarUiProof(suite, page, "touch-idle.png");
          await more.tap();
        } else {
          await row.hover();
          await expect.poll(opacity).toBe("1");
          await captureSidebarUiProof(suite, page, "desktop-hover.png");
          await more.click();
          await run.hover();
          await expect.poll(opacity).toBe("1");
          await page.keyboard.press("Escape");
          await run.waitFor({ state: "hidden" });
          await row.click();
          await page.mouse.move(700, 100);
          await expect.poll(opacity).toBe("0");
          await captureSidebarUiProof(suite, page, "desktop-rest.png");
          await row.press("Tab");
          expect(await more.evaluate((el) => el.matches(":focus-visible"))).toBe(true);
          await expect.poll(opacity).toBe("1");
          await page.keyboard.press("Enter");
        }
        await run.waitFor();
        if (touch) {
          await expect.poll(() => run.isEnabled()).toBe(true);
          await run.evaluate(async (el) => {
            const menu = el.closest('[role="menu"]');
            await Promise.all(menu?.getAnimations({ subtree: true }).map((a) => a.finished) ?? []);
          });
          await captureSidebarUiProof(suite, page, "touch-tap.png");
        }
      },
    );
  });
  it("marks a result read without leaving Activity and opens edit and clone drafts", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 800 } }, async ({ page }) => {
      const job = cronJob("weekly-digest", "Weekly digest", {
        configRevision: "digest-1",
        state: { lastMeaningfulResult: { atMs: 12, outcome: "progress", summary: "Draft ready" } },
      });
      const gateway = await installMockGateway(page, {
        featureMethods: cronSidebarFeatureMethods,
        presenceUsers: [{ id: "fixture-reader", name: "Fixture reader", self: true }],
        methodResponses: singleJobRunHistoryResponses(job, [], "digest"),
      });
      await page.goto(suite.server.baseUrl + "automations?activity");
      const row = await automationRow(page, job.id);
      const choose = async (name: string) => {
        await row.click({ button: "right" });
        await page.getByRole("menuitem", { name, exact: true }).click();
      };
      await choose("Mark as read");
      await expect
        .poll(() =>
          page.locator(".sidebar-automations").getByText("Unread", { exact: true }).count(),
        )
        .toBe(0);
      expect(new URL(page.url()).searchParams.has("activity")).toBe(true);
      await choose("Edit");
      await page.locator('.cron-page[data-panel-mode="job"] fieldset.cron-editor').waitFor();
      await choose("Clone");
      await page.locator('.cron-page[data-panel-mode="create"] fieldset.cron-editor').waitFor();
      expect(await gateway.getRequests("cron.add")).toHaveLength(0);
      expect(await gateway.getRequests("cron.update")).toHaveLength(0);
    });
  });
});
