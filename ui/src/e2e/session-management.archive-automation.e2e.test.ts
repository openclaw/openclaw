import { expect, it } from "vitest";
import type { CronJob } from "../api/types.ts";
import { createControlUiSessionRow as sessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { cronListResponseFixture } from "../test-helpers/cron.ts";
import { expectRequestCountStable } from "./chat-flow.test-support.ts";
import { createControlUiE2eContextOptions } from "./control-ui-e2e-suite.test-support.ts";
import * as ui from "./session-management.compact.test-support.ts";
import {
  captureUiProof,
  controlUiSessionUrl,
  createSessionManagementE2eSuite,
  waitForConfirmModal,
} from "./session-management.test-support.ts";

const suite = createSessionManagementE2eSuite();

const job: CronJob = {
  id: "nightly-digest",
  name: "Nightly digest",
  enabled: true,
  createdAtMs: 1,
  updatedAtMs: 1,
  schedule: { kind: "every", everyMs: 86_400_000 },
  sessionTarget: "isolated",
  wakeMode: "now",
  payload: { kind: "agentTurn", message: "Summarize the day." },
  state: {},
};

suite.define(() => {
  it.each(["sidebar", "list"] as const)(
    "confirms before archiving a conversation with automations from the %s",
    (surface) =>
      suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const main = sessionRow("agent:main:main", "Main", 1);
        const name = surface === "list" ? "handbook · nightly" : "Nightly owner";
        const target = sessionRow("agent:main:nightly", name, 2, {
          ...(surface === "list"
            ? {
                label: undefined,
                displayName: undefined,
                worktree: { repoRoot: "/demo/handbook", branch: "openclaw/nightly" },
              }
            : {}),
          hasAutomation: true,
        });
        const gateway = await ui.installSessionRows(page, [main, target], {
          sessionKey: main.key,
          sessionArchiveFiltering: true,
          methodResponses: {
            "cron.list": cronListResponseFixture({
              jobs: [job],
              snapshotRevision: "archive-automation-1",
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
            : controlUiSessionUrl(suite.server.baseUrl, main.key),
        );
        const row =
          surface === "list"
            ? page.locator(".session-row").filter({ hasText: name })
            : page.locator('.sidebar-recent-session[data-session-key="' + target.key + '"]');
        await ui.visible(row);

        await ui.archiveSession(page, row, surface);
        let dialog = await waitForConfirmModal(page);
        const automation = dialog.getByRole("listitem").filter({ hasText: "Nightly digest" });
        await automation.getByText("Nightly digest", { exact: true }).waitFor();
        await automation.getByText("Every 1 day", { exact: true }).waitFor();
        expect(await automation.textContent()).not.toContain(job.id);
        expect(await automation.getByRole("switch").count()).toBe(0);
        await captureUiProof(suite, page, "archive-automation-confirm-" + surface + ".png");
        const text = await dialog.textContent();
        expect(text).toContain(`Archive “${name}”?`);
        expect(text).toContain("This session’s automations will pause.");
        expect(text?.split(name)).toHaveLength(2);
        expect((await gateway.getRequests("cron.list")).map(({ params }) => params)).toContainEqual(
          expect.objectContaining({
            sessionKey: target.key,
            sessionId: target.sessionId,
            archiveEffects: true,
            includeDisabled: true,
            compact: true,
          }),
        );
        await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
        await dialog.waitFor({ state: "detached" });
        await expectRequestCountStable(gateway, "sessions.patch", 0);

        await ui.archiveSession(page, row, surface);
        dialog = await waitForConfirmModal(page);
        await dialog.getByRole("button", { name: "Archive anyway", exact: true }).click();
        const patch = await ui.sessionPatch(gateway, target.key, { archived: true });
        expect(patch.params).toMatchObject({
          key: target.key,
          expectedSessionId: target.sessionId,
          archived: true,
        });
      }),
  );

  it("archives a conversation without automations with no confirmation", () =>
    suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const main = sessionRow("agent:main:main", "Main", 1);
      const target = sessionRow("agent:main:plain", "Plain conversation", 2);
      const gateway = await ui.installSessionRows(page, [main, target], {
        sessionKey: main.key,
        sessionArchiveFiltering: true,
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, main.key));
      const row = page.locator('.sidebar-recent-session[data-session-key="' + target.key + '"]');
      await ui.visible(row);
      await ui.archiveSession(page, row, "sidebar");
      await ui.sessionPatch(gateway, target.key, { archived: true });
      expect(
        (await gateway.getRequests("cron.list")).filter(
          ({ params }) =>
            (params as { sessionKey?: string } | undefined)?.sessionKey === target.key,
        ),
      ).toEqual([]);
      expect(await page.locator("openclaw-modal-dialog dialog[open]").count()).toBe(0);
    }));

  it.each([
    { who: "admin", canManage: true },
    { who: "owner", canManage: true },
    { who: "member", canManage: false },
  ])("shows the $who what stayed on after an archive", ({ who, canManage }) =>
    suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const main = sessionRow("agent:main:main", "Main", 1);
      const target = sessionRow("agent:main:nightly", "Nightly owner", 2, {
        hasAutomation: true,
        sharingRole: "owner",
      });
      const linked = { ...job, configRevision: "digest-rev", canManage };
      const listed = (jobs: CronJob[]) =>
        cronListResponseFixture({
          jobs,
          snapshotRevision: "archive-automation-1",
          total: jobs.length,
          limit: 10,
          offset: 0,
          nextOffset: null,
          hasMore: false,
        });
      const gateway = await ui.installSessionRows(page, [main, target], {
        sessionKey: main.key,
        sessionArchiveFiltering: true,
        ...(who === "admin" ? {} : { operatorScopes: ["operator.read", "operator.write"] }),
        methodResponses: {
          "cron.get": linked,
          "cron.update": { ...linked, enabled: false },
          "cron.list": listed([linked]),
          "sessions.describe": { session: target },
          "sessions.patch": {
            ok: true,
            key: target.key,
            entry: { sessionId: target.sessionId, archivedAt: 1 },
            automationPause:
              who === "admin"
                ? {
                    status: "failed",
                    reason: "update",
                    paused: 0,
                    skipped: 0,
                    failures: { enabled: 1, disabled: 0, unknown: 0 },
                  }
                : { status: "skipped", reason: "requires-admin" },
          },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, main.key));
      const row = page.locator('.sidebar-recent-session[data-session-key="' + target.key + '"]');
      await ui.visible(row);
      await ui.archiveSession(page, row, "sidebar");
      const dialog = await waitForConfirmModal(page);
      await gateway.setMethodResponse("sessions.describe", {
        session: { ...target, archived: true },
      });
      await dialog.getByRole("button", { name: "Archive anyway", exact: true }).click();
      await ui.sessionPatch(gateway, target.key, { archived: true });
      await ui.visible(
        page.getByText(
          canManage
            ? "Still on: “Nightly digest”. Scheduled runs continue."
            : "Only an administrator can pause “Nightly digest”. Scheduled runs continue until then.",
        ),
      );
      await captureUiProof(suite, page, "archive-automation-" + who + ".png");
      await ui.expectNoRequests(gateway, "cron.update");
      if (!canManage) {
        expect(await page.getByRole("button", { name: /^Pause(:|$)/ }).count()).toBe(0);
        return;
      }
      await gateway.setMethodResponse(
        "cron.list",
        listed([linked, { ...linked, id: "unnamed", name: "Turned on later" }]),
      );
      await ui.button(page, "Pause: “Nightly digest”, Nightly owner").click();
      await ui.visible(page.getByText("Automations paused."));
      await expectRequestCountStable(gateway, "cron.update", 1);
      expect(await gateway.waitForRequest("cron.update")).toMatchObject({
        params: { id: linked.id, expectedConfigRevision: "digest-rev" },
      });
    }),
  );
});
