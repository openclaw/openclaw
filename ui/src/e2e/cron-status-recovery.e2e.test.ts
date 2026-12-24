import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway, reconnectMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { cronJob, cronList, cronSidebarFeatureMethods } from "./cron-fixtures.test-support.ts";

const suite = createControlUiE2eSuite({ name: "cron-status-recovery" });
const method = "cron.status";
const denial =
  "This connection doesn’t have read access to the scheduler’s status. Ask the person who manages your access to grant it.";
const failed = "Synthetic scheduler status lookup is unavailable.";
const job = cronJob("status-recovery", "Synthetic draft reminder");
const capture = process.env.OPENCLAW_CAPTURE_UI_PROOF === "1";

async function screenshot(page: Page, name: string, target: Locator, additional: Locator[] = []) {
  if (capture) {
    const frame = await takeControlUiScreenshotFrame(page, target, [target, ...additional], {
      animations: "disabled",
      elements: [target, ...additional],
    });
    await writeFile(path.join(suite.artifactDir, name + ".png"), frame.png);
  }
}

suite.define(() => {
  it.each([
    { name: "desktop", width: 1440, height: 900, phone: false },
    { name: "phone", width: 390, height: 844, phone: true },
  ])(
    "retires only the scheduler read error after a successful reconnect read ($name)",
    async ({ name, width, height, phone }) => {
      await suite.withPage(
        {
          viewport: { width, height },
          isMobile: phone,
          hasTouch: phone,
          locale: "en-US",
          colorScheme: "light",
          serviceWorkers: "block",
        },
        async ({ page }) => {
          const gateway = await installMockGateway(page, {
            operatorScopes: ["operator.read"],
            featureMethods: [...cronSidebarFeatureMethods, method],
            methodResponses: {
              "cron.list": cronList([job], "status-recovery"),
              [method]: {
                __mockError: {
                  code: "FORBIDDEN",
                  message: "Synthetic read denial",
                  retryable: false,
                  details: {
                    code: "MISSING_SCOPE",
                    missingScope: "operator.read",
                    requiredScopes: ["operator.read"],
                  },
                },
              },
            },
          });
          const navigate = await page.goto(suite.server.baseUrl + "cron");
          expect(navigate?.ok()).toBe(true);
          const denied = page.getByRole("alert").filter({ hasText: denial });
          const unavailable = page.getByRole("alert").filter({ hasText: failed });
          const disabled = page.getByText("Scheduler disabled", { exact: true });
          await denied.waitFor();
          const documentStart = await page.evaluate(() => performance.timeOrigin);
          await screenshot(page, "01-denied", denied);
          const statusCounts = [(await gateway.getRequests(method)).length];
          const connections = [(await gateway.getRequests("connect")).length];
          expect(statusCounts).toEqual([1]);

          const afterDenied = await gateway.deferNext(method);
          await reconnectMockGateway(page, gateway);
          await gateway.waitForRequest(method, { after: afterDenied });
          await denied.waitFor();
          expect(await disabled.count()).toBe(0);
          await screenshot(page, "02-pending-after-denial", denied);
          await gateway.rejectDeferred(method, {
            code: "UNAVAILABLE",
            message: failed,
            retryable: false,
          });
          await unavailable.waitFor();
          expect(await denied.count()).toBe(0);
          await screenshot(page, "03-failed-reread", unavailable);
          statusCounts.push((await gateway.getRequests(method)).length);
          connections.push((await gateway.getRequests("connect")).length);

          const afterFailure = await gateway.deferNext(method);
          await reconnectMockGateway(page, gateway);
          await gateway.waitForRequest(method, { after: afterFailure });
          await unavailable.waitFor();
          expect(await disabled.count()).toBe(0);
          await screenshot(page, "04-pending-after-failure", unavailable);
          await gateway.resolveDeferred(method, { enabled: false, jobs: 1, nextWakeAtMs: null });
          await disabled.waitFor();
          const stale = await unavailable.isVisible();
          await screenshot(page, "05-successful-reread", disabled, stale ? [unavailable] : []);
          statusCounts.push((await gateway.getRequests(method)).length);
          connections.push((await gateway.getRequests("connect")).length);
          expect(statusCounts).toEqual([1, 2, 3]);
          expect(connections).toEqual([1, 2, 3]);
          const sameDocument =
            (await page.evaluate(() => performance.timeOrigin)) === documentStart;
          expect(sameDocument).toBe(true);
          const methods = (await gateway.getRequests()).map((request) => request.method);
          const writes = methods.filter((m) =>
            /^(cron[.](add|update|run|remove)|config[.](apply|set|patch)|device[.]pair[.])/.test(m),
          );
          expect(writes).toEqual([]);
          expect(await page.locator(".app-toast--error").count()).toBe(0);
          expect(await page.getByRole("button", { name: "Retry", exact: true }).count()).toBe(0);
          if (capture) {
            await writeFile(
              path.join(suite.artifactDir, "receipt.json"),
              JSON.stringify(
                {
                  name,
                  width,
                  height,
                  stale,
                  sameDocument,
                  methods,
                  statusCounts,
                  connections,
                  writes,
                },
                null,
                2,
              ),
            );
          }
          expect(stale, "a successful status response must retire the earlier read failure").toBe(
            false,
          );
        },
      );
    },
    35_000,
  );
});
