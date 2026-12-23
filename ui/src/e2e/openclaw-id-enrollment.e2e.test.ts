import { expect, it } from "vitest";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { navigationDrawerToggle } from "../test-helpers/control-ui-navigation.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "OpenClaw ID device approval" });

suite.define(() => {
  it.each([
    { channel: "local_operator", width: 1280 },
    { channel: "tunnel", width: 400 },
  ])(
    "approves a new owner device over $channel without a legacy link",
    async ({ channel, width }) => {
      await suite.withPage(
        { ...createControlUiE2eContextOptions(), viewport: { width, height: 720 } },
        async ({ page }) => {
          const local = channel === "local_operator";
          const device = {
            operationId: "synthetic-operation",
            role: "owner",
            code: "ABCD-2345",
            expiresAtMs: Date.now() + 120_000,
          };
          let ready = false;
          const approvals: unknown[] = [];
          await installMockGateway(
            page,
            {
              openclawIdEnabled: true,
              featureMethods: [
                ...defaultControlUiFeatureMethods,
                "openclawId.status",
                "openclawId.authority",
                "openclawId.reset",
                "openclawId.enrollment.pending",
                "openclawId.enrollment.approve",
              ],
              methodResponses: {
                "openclawId.status": {
                  channel,
                  status: { state: "on" },
                  link: { linked: false },
                  owner: local,
                  connection: { kind: local ? "local" : "none" },
                  services: { clientId: "control-ui" },
                  accountSignIn: local ? "popup" : null,
                  remoteAccessSetup: local ? "local" : null,
                },
                "openclawId.reset": { state: "idle" },
              },
            },
            {
              requestHandlers: {
                "openclawId.enrollment.pending": async () => ({ pending: ready ? device : null }),
                "openclawId.enrollment.approve": async (params) => {
                  approvals.push(params);
                  return { ok: true };
                },
              },
            },
          );
          await page.goto(new URL("new", suite.server.baseUrl).href);
          await page.waitForFunction(() => window.openclawControlUi?.snapshot().ready);
          if (width === 400) {
            await navigationDrawerToggle(page).click();
          }
          await page.locator("openclaw-app-sidebar:visible .sidebar-identity-card").click();
          const entry = page.locator('[data-value="openclaw-id:enroll"]');
          await entry.waitFor();
          expect(await page.locator('[data-value="openclaw-id:reset"]').isVisible()).toBe(local);
          await entry.click();
          const dialog = page.getByRole("dialog", { name: "Approve another device" });
          await dialog.getByText("No device is waiting", { exact: false }).waitFor();
          ready = true;
          await dialog.getByRole("button", { name: "Refresh" }).click();
          await dialog.getByText(device.code).waitFor();
          await dialog.getByText("Owner access", { exact: true }).waitFor();
          const approve = dialog.getByRole("button", { name: "Approve device", exact: true });
          expect(await approve.isDisabled()).toBe(true);
          expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
          expect(
            await approve.evaluate(
              (node) => node.getBoundingClientRect().bottom <= window.innerHeight,
            ),
          ).toBe(true);
          if (process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR) {
            await page.screenshot({
              path: `${suite.artifactDir}/${width}-approval.png`,
              animations: "disabled",
            });
          }
          await dialog.getByRole("checkbox", { name: /same code/ }).check();
          await approve.click();
          await dialog.getByText("Device approved", { exact: false }).waitFor();
          expect(approvals).toEqual([{ operationId: device.operationId, code: device.code }]);
          await dialog.getByRole("button", { name: "Close", exact: true }).click();
          await dialog.waitFor({ state: "hidden" });
        },
      );
    },
  );

  it("keeps an owner-first approval waiting until the new device confirms", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1280, height: 720 } },
      async ({ page }) => {
        const device = {
          operationId: "synthetic-operation",
          role: "owner",
          code: "HWBW-YY82",
          expiresAtMs: Date.now() + 120_000,
        };
        const confirmed = Promise.withResolvers<void>();
        const expired = Promise.withResolvers<void>();
        let approvals = 0;
        await installMockGateway(
          page,
          {
            openclawIdEnabled: true,
            featureMethods: [
              ...defaultControlUiFeatureMethods,
              "openclawId.status",
              "openclawId.authority",
              "openclawId.reset",
              "openclawId.enrollment.pending",
              "openclawId.enrollment.approve",
            ],
            methodResponses: {
              "openclawId.status": {
                channel: "local_operator",
                status: { state: "on" },
                link: { linked: false },
                owner: true,
                connection: { kind: "local" },
                services: { clientId: "control-ui" },
                accountSignIn: "popup",
                remoteAccessSetup: "local",
              },
              "openclawId.reset": { state: "idle" },
            },
          },
          {
            requestHandlers: {
              "openclawId.enrollment.pending": async () => ({ pending: device }),
              "openclawId.enrollment.approve": async () => {
                if (++approvals === 1) {
                  await expired.promise;
                  return {
                    __mockError: {
                      code: "INVALID_REQUEST",
                      message: "Synthetic expired approval",
                      details: { code: "approval_expired" },
                    },
                  };
                }
                await confirmed.promise;
                return { ok: true };
              },
            },
          },
        );
        await page.goto(new URL("new", suite.server.baseUrl).href);
        await page.waitForFunction(() => window.openclawControlUi?.snapshot().ready);
        await page.locator("openclaw-app-sidebar:visible .sidebar-identity-card").click();
        await page.locator('[data-value="openclaw-id:enroll"]').click();
        const dialog = page.getByRole("dialog", { name: "Approve another device" });
        await dialog.getByText(device.code).waitFor();
        await dialog.getByRole("checkbox", { name: /same code/ }).check();
        await dialog.getByRole("button", { name: "Approve device", exact: true }).click();
        await dialog.getByText("Waiting for the new device to confirm", { exact: false }).waitFor();
        expect(await dialog.getByRole("alert").count()).toBe(0);
        expect(await dialog.getByRole("button", { name: "Refresh" }).isDisabled()).toBe(true);
        if (process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR) {
          await page.screenshot({
            path: `${suite.artifactDir}/owner-first-waiting.png`,
            animations: "disabled",
          });
        }
        expired.resolve();
        await dialog.getByText("Your approval timed out", { exact: false }).waitFor();
        await dialog.getByText(device.code).waitFor();
        if (process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR) {
          await page.screenshot({
            path: `${suite.artifactDir}/owner-first-approve-again.png`,
            animations: "disabled",
          });
        }
        await dialog.getByRole("checkbox", { name: /same code/ }).check();
        await dialog.getByRole("button", { name: "Approve device", exact: true }).click();
        confirmed.resolve();
        await dialog.getByText("Device approved", { exact: false }).waitFor();
      },
    );
  });
});
