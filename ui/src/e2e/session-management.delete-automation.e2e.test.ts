import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import type { CronJob } from "../api/types.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow as sessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { cronListResponseFixture } from "../test-helpers/cron.ts";
import { expectRequestCountStable } from "./chat-flow.test-support.ts";
import { createControlUiE2eContextOptions } from "./control-ui-e2e-suite.test-support.ts";
import * as ui from "./session-management.compact.test-support.ts";
import * as support from "./session-management.test-support.ts";

const suite = support.createSessionManagementE2eSuite();

suite.define(() => {
  it.each(["sidebar", "list"] as const)(
    "pauses a lasting source automation only after confirmation from the %s",
    (surface) =>
      suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const main = sessionRow("agent:main:main", "Main", 1);
        const target = sessionRow("agent:main:backup", "Backup maintenance", 2, {
          label: "",
          hasAutomation: false,
        });
        const gateway = await ui.installSessionRows(page, [main, target], {
          featureMethods: [
            ...defaultControlUiFeatureMethods,
            "cron.get",
            "cron.list",
            "cron.update",
          ],
          sessionKey: main.key,
          methodDelays: { "users.list": "forever" },
          methodResponses: {
            "sessions.delete": { ok: true, deleted: true },
            "cron.update": { id: "nightly-backup", enabled: false },
            "cron.get": { id: "nightly-backup", configRevision: "backup-rev", enabled: true },
            "cron.list": cronListResponseFixture({
              jobs: [
                {
                  id: "nightly-backup",
                  name: "Nightly backup",
                  lifetime: "lasting",
                  configRevision: "backup-rev",
                  sessionRelation: "source",
                  canManage: true,
                  enabled: true,
                  createdAtMs: 1,
                  updatedAtMs: 1,
                  schedule: { kind: "every", everyMs: 86_400_000 },
                  sessionTarget: "isolated",
                  wakeMode: "now",
                  payload: { kind: "command", argv: ["echo", "synthetic backup"] },
                  state: {},
                },
              ],
              snapshotRevision: "delete-automation-1",
              total: 1,
              limit: 10,
              offset: 0,
              nextOffset: null,
              hasMore: false,
            }),
          },
        });
        await page.goto(
          surface === "list"
            ? suite.server.baseUrl + "sessions"
            : support.controlUiSessionUrl(suite.server.baseUrl, main.key),
        );
        const row =
          surface === "list"
            ? page.locator(".session-row").filter({ hasText: target.displayName })
            : page.locator('.sidebar-recent-session[data-session-key="' + target.key + '"]');
        const openDelete = async () => {
          await ui.visible(row);
          const openingFrame =
            surface === "sidebar"
              ? await page.addStyleTag({
                  content: `openclaw-session-menu .session-menu__panel[data-phase="opening"] {
                    animation-play-state: paused;
                    animation-delay: -1ms;
                  }`,
                })
              : null;
          if (surface === "sidebar") {
            await row.click({ button: "right" });
          } else {
            await ui.button(row, "Open session menu", false).click();
          }
          const menu = page.getByRole("menu", { name: "Actions for Backup maintenance" });
          await ui.menuItem(menu, "Advanced").click();
          await gateway.setMethodDelay("users.list", null);
          await openingFrame?.evaluate((style) => style.parentNode?.removeChild(style));
          await support.activateSelfRemovingControl(
            ui.menuItem(page.locator("openclaw-session-menu"), "Delete…"),
          );
          const dialog = await support.waitForConfirmModal(page);
          await dialog.getByText("Nightly backup", { exact: true }).waitFor();
          return dialog;
        };
        let dialog = await openDelete();
        const panel = dialog.locator(".oc-dialog");
        const frame = await takeControlUiScreenshotFrame(page, panel, [panel], {
          elements: [panel],
          animations: "disabled",
        });
        await writeFile(
          path.join(suite.artifactDir, "delete-automation-" + surface + ".png"),
          frame.elements[0]!.png,
        );
        const text = await dialog.textContent();
        expect.soft(text).toContain("Delete “Backup maintenance”?");
        expect.soft(text).toContain("Pausing (1)");
        expect.soft(text).not.toContain("may keep running");
        expect.soft(text).toContain("Edit or delete automations to remove copied chat text");
        expect(await gateway.waitForRequest("cron.list")).toMatchObject({
          params: {
            sessionKey: target.key,
            sessionId: target.sessionId,
            includeDisabled: true,
            enabled: "all",
          },
        });
        await ui.button(dialog, "Cancel").click();
        await dialog.waitFor({ state: "detached" });
        await expectRequestCountStable(gateway, "sessions.delete", 0);
        await ui.expectNoRequests(gateway, "cron.update");
        dialog = await openDelete();
        await gateway.setSessionsListResponse(support.sessionsListResponse([main]));
        await ui.button(dialog, "Delete chat").click();
        expect((await gateway.waitForRequest("cron.update")).params).toEqual({
          id: "nightly-backup",
          expectedConfigRevision: "backup-rev",
          patch: { enabled: false },
        });
        expect(await gateway.waitForRequest("sessions.delete")).toMatchObject({
          params: { key: target.key, expectedSessionId: target.sessionId, deleteTranscript: true },
        });
        await row.waitFor({ state: "detached" });
        await expectRequestCountStable(gateway, "sessions.delete", 1);
        await ui.expectNoRequests(gateway, "cron.remove", "cron.run");
      }),
  );

  const backup: CronJob = {
    id: "nightly-backup",
    name: "Nightly backup",
    lifetime: "lasting",
    configRevision: "backup-rev",
    sessionRelation: "source",
    canManage: true,
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule: { kind: "every", everyMs: 86_400_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "command", argv: ["echo", "synthetic backup"] },
    state: {},
  };
  const cronList = (job: CronJob) =>
    cronListResponseFixture({
      jobs: [job],
      snapshotRevision: "delete-automation-1",
      total: 1,
      limit: 10,
      offset: 0,
      nextOffset: null,
      hasMore: false,
    });
  const offline = { __mockError: { code: "UNAVAILABLE", message: "offline" } };

  async function confirmDelete(
    page: Page,
    methodResponses: Record<string, unknown>,
    unanswered?: string,
  ) {
    const main = sessionRow("agent:main:main", "Main", 1);
    const target = sessionRow("agent:main:backup", "Backup maintenance", 2, {
      hasAutomation: true,
    });
    const gateway = await ui.installSessionRows(page, [main, target], {
      featureMethods: [...defaultControlUiFeatureMethods, "cron.get", "cron.list", "cron.update"],
      sessionKey: main.key,
      ...(unanswered ? { methodDelays: { [unanswered]: "forever" as const } } : {}),
      methodResponses: {
        "cron.get": backup,
        "cron.list": cronList(backup),
        "sessions.delete": { ok: true, deleted: true },
        ...methodResponses,
      },
    });
    await page.goto(suite.server.baseUrl + "sessions");
    const row = page.locator(".session-row").filter({ hasText: "Backup maintenance" });
    await ui.visible(row);
    await ui.button(row, "Open session menu", false).click();
    const menu = page.getByRole("menu", { name: "Actions for Backup maintenance" });
    await ui.menuItem(menu, "Advanced").click();
    await support.activateSelfRemovingControl(ui.menuItem(page, /^Delete/, false));
    const dialog = await support.waitForConfirmModal(page);
    const text = await dialog.textContent();
    await ui.button(dialog, "Delete chat").click();
    return { gateway, text };
  }

  it("keeps the automation paused when the delete fails, as the dialog said", () =>
    suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const { gateway, text } = await confirmDelete(page, {
        "cron.update": { ...backup, enabled: false },
        "sessions.delete": offline,
      });
      expect(text).toContain("Pauses still apply if deletion fails.");
      await gateway.waitForRequest("sessions.delete");
      await expectRequestCountStable(gateway, "cron.update", 1);
      expect(await gateway.waitForRequest("cron.update")).toMatchObject({
        params: { id: backup.id, patch: { enabled: false } },
      });
    }));

  it("deletes nothing while an automation can’t be paused, then deletes on Try again", () =>
    suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const { gateway } = await confirmDelete(page, { "cron.update": offline });
      const stopped = await support.waitForConfirmModal(page);
      await ui.visible(stopped.getByText("Deletion stopped"));
      await support.captureUiProof(suite, page, "delete-automation-stopped.png");
      await ui.visible(
        stopped.getByText(
          "Couldn’t confirm that “Nightly backup” is paused. No chats were deleted.",
        ),
      );
      expect(await ui.requestCount(gateway, "cron.update")).toBe(2);
      await ui.expectNoRequests(gateway, "sessions.delete");
      await gateway.setMethodResponse("cron.update", { ...backup, enabled: false });
      await ui.button(stopped, "Try again").click();
      await ui.button(page, "Delete chat").click();
      await gateway.waitForRequest("sessions.delete");
      await expectRequestCountStable(gateway, "sessions.delete", 1);
    }));

  it("says that a lost connection ended the delete and waits for the person", () =>
    suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const { gateway } = await confirmDelete(
        page,
        {
          "cron.update": { ...backup, enabled: false },
        },
        "cron.update",
      );
      await gateway.waitForRequest("cron.update");
      await gateway.closeLatest(1006, "synthetic network interruption");
      const notice = page
        .locator(".app-toast")
        .filter({ hasText: "The chat wasn’t deleted because the connection was lost." });
      await notice.waitFor();
      await ui.visible(page.locator(".session-row").filter({ hasText: "Backup maintenance" }));
      await page.locator(".session-row").first().waitFor();
      await support.captureUiProof(suite, page, "delete-automation-connection.png");
      await expectRequestCountStable(gateway, "cron.update", 1);
      await ui.expectNoRequests(gateway, "sessions.delete");
      expect(await notice.count()).toBe(1);
    }));

  it("reports a temporary automation the Gateway could not end", () =>
    suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const { gateway, text } = await confirmDelete(page, {
        "cron.list": cronList({
          ...backup,
          lifetime: "temporary",
          retirementRetentionMs: 7 * 86_400_000,
        }),
        "sessions.delete": {
          ok: true,
          deleted: true,
          automationPause: {
            status: "failed",
            reason: "update",
            paused: 0,
            skipped: 0,
            failures: { enabled: 1, disabled: 0, unknown: 0 },
          },
        },
      });
      expect(text).toContain("Stopping (1)");
      expect(text).not.toContain("Pausing (");
      await gateway.waitForRequest("sessions.delete");
      await ui.expectNoRequests(gateway, "cron.update");
      await page.locator(".app-toast").first().waitFor();
      await support.captureUiProof(suite, page, "delete-automation-temporary.png");
      await ui.visible(
        page.getByText(
          "Chat deleted, but some of its automations may still run. Turn them off in Automations.",
        ),
      );
    }));
});
