import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { sourceConfigSnapshot } from "../lib/config/config-snapshot.test-support.ts";
import {
  emptyPairingSnapshot,
  pairingRequest,
  pairingSnapshot,
} from "../pages/channels/pairing.test-support.ts";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
  pauseVirtualClock,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
const suite = createControlUiE2eSuite({
  name: "Pairing inventory readiness",
  startServerBeforeBrowser: true,
});
suite.define(() => {
  it("reports pairing actions and an acknowledged action's failed follow-up read", async () => {
    await suite.withPage(
      {
        colorScheme: "light",
        locale: "en-US",
        viewport: { width: 1280, height: 1000 },
        reducedMotion: "reduce",
        serviceWorkers: "block",
      },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          featureMethods: [
            ...defaultControlUiFeatureMethods,
            "channels.pairing.list",
            "channels.pairing.approve",
            "channels.pairing.dismiss",
          ],
          methodResponses: {
            "config.get": sourceConfigSnapshot({}, "pairing-actions"),
            "plugins.list": { plugins: [], diagnostics: [], mutationAllowed: true },
            "plugins.controlUi.list": { plugins: [], diagnostics: [], revision: "empty" },
            "channels.pairing.list": pairingSnapshot(),
          },
        });
        const artifacts =
          process.env.OPENCLAW_CAPTURE_UI_PROOF === "1"
            ? createControlUiE2eArtifactDir("channel-pairing-actions-after")
            : undefined;
        const errorToasts = page.locator("openclaw-toast-host .app-toast--error[data-active=true]");
        async function capture(stage: string, surface: ReturnType<typeof page.locator>) {
          if (artifacts) {
            const frame = await takeControlUiScreenshotFrame(
              page,
              surface,
              [surface, errorToasts],
              {
                elements: [surface, errorToasts],
                animations: "disabled",
              },
            );
            await writeFile(path.join(artifacts, `${stage}.png`), frame.png);
          }
        }
        await page.clock.install();
        await page.goto(suite.server.baseUrl + "settings/channels");
        const queue = page.locator("#channels-pairing-requests");
        const row = queue.locator(".channels-pairing-request");
        const dialog = page.getByRole("dialog");
        const dialogBody = dialog.locator(".channels-pairing-dialog .oc-dialog__body");
        const dialogActions = dialog.locator("openclaw-modal-actions");
        const queueError = queue.locator(".channels-pairing-feedback[role=alert]");
        for (const [action, title] of [
          ["Approve", "DM access wasn’t approved"],
          ["Dismiss", "The DM access request wasn’t dismissed"],
        ] as const) {
          const method = `channels.pairing.${action.toLowerCase()}`;
          await row.getByRole("button", { name: new RegExp(`^${action}`) }).click();
          const notify = dialog.getByRole("checkbox", {
            name: "Notify the requester after approval",
          });
          if (action === "Approve") {
            await notify.check();
          }
          const confirm = dialogActions.getByRole("button", { name: action, exact: true });
          const before = await gateway.deferNext(method);
          await confirm.click();
          const sent = await gateway.waitForRequest(method, { after: before });
          expect(sent.params).toMatchObject({
            channel: pairingRequest.channel,
            accountId: pairingRequest.accountId,
            requestId: pairingRequest.requestId,
            ...(action === "Approve" ? { notify: true } : {}),
          });
          await dialog.getByRole("button", { name: "Loading…", exact: true }).waitFor();
          if (action === "Approve") {
            await pauseVirtualClock(page);
          }
          const failure = `${action} request rejected by Gateway`;
          await gateway.rejectDeferred(method, { code: "FORBIDDEN", message: failure });
          const toast = errorToasts.filter({ hasText: title });
          await toast.waitFor();
          expect(await errorToasts.count()).toBe(1);
          expect(await toast.locator(".app-toast__description").textContent()).toBe(
            "Ask an admin to check your permissions for this action.",
          );
          expect(await dialogBody.getByRole("alert").count()).toBe(0);
          expect(await queueError.count()).toBe(0);
          expect(await toast.locator("details").getAttribute("open")).toBeNull();
          await capture(`${action.toLowerCase()}-modal`, dialog);
          expect(await confirm.isEnabled()).toBe(true);
          if (action === "Approve") {
            expect(await notify.isChecked()).toBe(true);
          }
          await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
          await dialog.waitFor({ state: "hidden" });
          await toast.waitFor();
          expect(await queueError.count()).toBe(0);
          expect(
            await row.getByRole("button", { name: new RegExp(`^${action}`) }).isEnabled(),
          ).toBe(true);
          expect(await page.getByRole("button", { name: /^Retry/ }).count()).toBe(0);
          await capture(`${action.toLowerCase()}-queue`, queue);
          if (action === "Approve") {
            await page.clock.runFor(9_999);
            expect(await toast.isVisible()).toBe(true);
            await page.clock.runFor(1);
            await toast.waitFor({ state: "detached" });
            await page.clock.resume();
          } else {
            await toast.getByRole("button", { name: "Dismiss", exact: true }).click();
            await toast.waitFor({ state: "detached" });
          }
        }

        await row.getByRole("button", { name: /^Approve/ }).click();
        const beforeLoss = await gateway.deferNext("channels.pairing.approve");
        await dialog.getByRole("button", { name: "Approve", exact: true }).click();
        await gateway.waitForRequest("channels.pairing.approve", { after: beforeLoss });
        const beforeReconnect = (await gateway.getRequests("channels.pairing.list")).length;
        await gateway.closeLatest(1011, "Synthetic connection loss");
        await gateway.waitForRequest("channels.pairing.list", { after: beforeReconnect });
        const unconfirmed = errorToasts.filter({ hasText: "Couldn’t confirm DM access approval" });
        await unconfirmed.waitFor();
        expect(await errorToasts.count()).toBe(1);
        expect(await unconfirmed.locator(".app-toast__description").textContent()).toBe(
          "Refresh the request list before trying again.",
        );
        expect(await dialogBody.getByRole("alert").count()).toBe(0);
        expect(await gateway.getRequests("channels.pairing.approve")).toHaveLength(2);
        await capture("approval-unacknowledged", dialog);
        await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
        await unconfirmed.getByRole("button", { name: "Dismiss", exact: true }).click();
        await unconfirmed.waitFor({ state: "detached" });

        await row.getByRole("button", { name: /^Approve/ }).click();
        await gateway.setMethodResponse("channels.pairing.approve", {
          requestId: pairingRequest.requestId,
          senderId: pairingRequest.senderId,
          notification: "not-requested",
          commandOwnerBootstrap: "not-requested",
          identityLink: "not-requested",
        });
        await gateway.setMethodResponse("channels.pairing.list", {
          __mockError: { code: "UNAVAILABLE", message: "DM access refresh unavailable" },
        });
        await dialog.getByRole("button", { name: "Approve", exact: true }).click();
        await dialog.waitFor({ state: "hidden" });
        await queue.getByText("DM access approved.", { exact: true }).waitFor();
        await errorToasts.filter({ hasText: "Couldn’t refresh DM access requests" }).waitFor();
        expect(await errorToasts.count()).toBe(1);
        expect(await errorToasts.textContent()).toContain("Your change was saved.");
        expect(await queueError.count()).toBe(0);
        expect(await row.count()).toBe(0);
        await capture("approved-refresh-failure", queue);
      },
    );
  });

  it("does not report no pairing accounts after a failed first inventory", async () => {
    await suite.withPage(
      {
        colorScheme: "light",
        locale: "en-US",
        viewport: { width: 1280, height: 1000 },
        serviceWorkers: "block",
      },
      async ({ page }) => {
        const config = { channels: { telegram: { enabled: true, dmPolicy: "pairing" } } };
        const gateway = await installMockGateway(page, {
          featureMethods: [...defaultControlUiFeatureMethods, "channels.pairing.list"],
          methodResponses: {
            "config.get": sourceConfigSnapshot(config, "pairing-readiness"),
            "plugins.list": { plugins: [], diagnostics: [], mutationAllowed: true },
            "plugins.controlUi.list": { plugins: [], diagnostics: [], revision: "empty" },
            "channels.status": {
              ts: Date.now(),
              channelOrder: ["telegram"],
              channelLabels: { telegram: "Telegram" },
              channels: { telegram: { configured: true, running: true } },
              channelAccounts: {},
              channelDefaultAccountId: {},
            },
            "channels.pairing.list": {
              __mockError: {
                code: "UNAVAILABLE",
                message: "DM access inventory temporarily unavailable",
                retryable: true,
              },
            },
          },
        });
        await page.goto(suite.server.baseUrl + "settings/channels");
        const queue = page.locator("#channels-pairing-requests");
        const errorToasts = page.locator("openclaw-toast-host .app-toast--error[data-active=true]");
        const queueError = queue.locator(".channels-pairing-feedback[role=alert]");
        const loadError = errorToasts.filter({ hasText: "Couldn’t load DM access requests" });
        await loadError.waitFor();
        expect(await errorToasts.count()).toBe(1);
        expect(await queueError.count()).toBe(0);
        const artifacts =
          process.env.OPENCLAW_CAPTURE_UI_PROOF === "1"
            ? createControlUiE2eArtifactDir("pairing-inventory-readiness-after")
            : undefined;
        if (artifacts) {
          const frame = await takeControlUiScreenshotFrame(page, queue, [queue, loadError], {
            elements: [queue, loadError],
            animations: "disabled",
            scrollTo: queue,
          });
          await writeFile(path.join(artifacts, "first-pairing-failure.png"), frame.png);
        }
        await loadError.getByRole("button", { name: "Dismiss", exact: true }).click();
        await loadError.waitFor({ state: "detached" });
        const empty = queue.getByText("No channel accounts use DM access requests yet.", {
          exact: true,
        });
        expect.soft(await empty.count()).toBe(0);
        const refresh = queue.getByRole("button", { name: "Refresh", exact: true });
        const before = (await gateway.getRequests("channels.pairing.list")).length;
        await gateway.setMethodResponse("channels.pairing.list", emptyPairingSnapshot());
        await gateway.deferNext("channels.pairing.list");
        await refresh.click();
        await gateway.waitForRequest("channels.pairing.list", { after: before });
        await queue.locator(".settings-loading-skeleton").waitFor();
        expect(await empty.count()).toBe(0);
        await gateway.resolveDeferred("channels.pairing.list");
        await empty.waitFor();
        await gateway.setMethodResponse(
          "channels.pairing.list",
          pairingSnapshot({
            accounts: [
              {
                channel: "telegram",
                channelLabel: "Telegram",
                accountId: "default",
                accountLabel: "Garden bot",
                notifySupported: true,
              },
            ],
            requests: [],
            commandOwnerConfigured: true,
          }),
        );
        await refresh.click();
        await queue.getByText("No DM access requests yet.", { exact: true }).waitFor();
        expect(await empty.count()).toBe(0);
        await gateway.setMethodResponse("channels.pairing.list", {
          __mockError: { code: "UNAVAILABLE", message: "Later DM access read failed" },
        });
        await refresh.click();
        const refreshError = errorToasts.filter({ hasText: "Couldn’t refresh DM access requests" });
        await refreshError.waitFor();
        expect(await errorToasts.count()).toBe(1);
        expect(await queueError.count()).toBe(0);
        if (artifacts) {
          const frame = await takeControlUiScreenshotFrame(page, queue, [queue, refreshError], {
            elements: [queue, refreshError],
            animations: "disabled",
            scrollTo: queue,
          });
          await writeFile(path.join(artifacts, "manual-pairing-refresh-failure.png"), frame.png);
        }
        expect(
          await queue.getByText("No DM access requests yet.", { exact: true }).isVisible(),
        ).toBe(true);
        expect(await empty.count()).toBe(0);
        expect(await gateway.getRequests("channels.pairing.approve")).toHaveLength(0);
        expect(await gateway.getRequests("channels.pairing.dismiss")).toHaveLength(0);
      },
    );
  });
});
