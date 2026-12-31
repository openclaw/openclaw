import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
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
          featureMethods: [...defaultControlUiFeatureMethods, "cron.list", "cron.update"],
          sessionKey: main.key,
          methodDelays: { "users.list": "forever" },
          methodResponses: {
            "sessions.delete": { ok: true, deleted: true },
            "cron.update": { id: "nightly-backup", enabled: false },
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
        expect.soft(text).toContain("Pauses still apply if deletion fails.");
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
});
