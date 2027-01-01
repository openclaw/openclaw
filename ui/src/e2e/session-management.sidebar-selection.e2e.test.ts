import { it, expect } from "vitest";
import { createControlUiSessionRow as sessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import * as ui from "./session-management.compact.test-support.ts";
import {
  captureUiProof,
  createSessionManagementE2eSuite,
  requireRecord,
} from "./session-management.test-support.ts";

const suite = createSessionManagementE2eSuite();

suite.define(() => {
  it("dismisses a sidebar selection outside its rows without losing batch menu actions", () =>
    ui.withSessionPage(suite, async (page) => {
      const now = Date.parse("2026-07-01T16:00:00Z");
      const rows = ["Outline", "Research", "Notes"].map((name, index) =>
        sessionRow(`agent:main:${name.toLowerCase()}`, name, now - index * 1000),
      );
      const gateway = await ui.installSessionRows(page, [
        sessionRow("agent:main:main", "Main", now),
        ...rows,
      ]);
      await page.goto(`${suite.server.baseUrl}chat`);
      const sidebar = page.locator("openclaw-app-sidebar");
      const [first, second, other] = rows.map(({ key }) =>
        ui.sessionRows(sidebar)(key).locator(".sidebar-recent-session__link"),
      );
      const selected = sidebar.locator(".sidebar-recent-session--selected");
      const selectPair = async (extend = false) => {
        await first!.click({ modifiers: ["Alt"] });
        await second!.click({ modifiers: [extend ? "Shift" : "Alt"] });
        await ui.expectCount(selected, 2);
      };
      const thread = page.locator(".chat-thread");
      await selectPair(true);
      await thread.click({ position: { x: 12, y: 12 } });
      await captureUiProof(suite, page, "sidebar-after-outside-click.png");
      await ui.expectCount(selected, 0);

      const blank = sidebar.locator(".sidebar-shell__body");
      const { height } = await ui.bounds(blank);
      await selectPair();
      await blank.click({ position: { x: 10, y: Math.floor(height) - 12 } });
      await ui.expectCount(selected, 0);
      await selectPair();
      await thread.click({ button: "right", position: { x: 12, y: 12 } });
      await ui.expectCount(selected, 0);
      await selectPair();
      await page.keyboard.press("Escape");
      await ui.expectCount(selected, 0);
      await selectPair();
      await sidebar.getByRole("button", { name: "Filter & sort" }).click();
      await ui.expectCount(selected, 0);
      await page.keyboard.press("Escape");
      await selectPair();
      await other!.click({ button: "right" });
      const menu = page.locator("openclaw-session-menu");
      await ui.visible(ui.menuItem(menu, "Mark as unread"));
      await ui.expectCount(selected, 0);
      await page.keyboard.press("Escape");
      await selectPair();
      await first!.click({ button: "right" });
      const batch = ui.menuItem(menu, "Mark 2 as unread");
      await ui.visible(batch);
      await page.keyboard.press("Escape");
      await batch.waitFor({ state: "hidden" });
      await ui.expectCount(selected, 2);
      await first!.click({ button: "right" });
      await batch.click();
      const request = await gateway.waitForRequest("sessions.patchMany");
      expect(requireRecord(request.params)).toMatchObject({
        patch: { unread: true },
        targets: rows.slice(0, 2).map(({ key }) => ({ key })),
      });
    }));
});
