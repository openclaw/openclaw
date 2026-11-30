import { expect, it } from "vitest";
import { SIDEBAR_SESSION_ROSTER_LIMIT } from "../../../src/shared/session-list-limits.ts";
import { createControlUiSessionRow as sessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { createControlUiE2eContextOptions } from "./control-ui-e2e-suite.test-support.ts";
import {
  createSessionManagementE2eSuite,
  installMockGateway,
  sessionsListResponse,
  controlUiSessionUrl,
} from "./session-management.test-support.ts";

const suite = createSessionManagementE2eSuite();
suite.define(() => {
  it.each([false, true])("gets past hidden-only pages (retry=%s)", async (retry) => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const limit = SIDEBAR_SESSION_ROSTER_LIMIT;
      const rows = Array.from({ length: limit * 2 + 1 }, (_, index) =>
        sessionRow(
          index >= 7 && index < limit * 2
            ? "agent:main:cron:hidden-" + index
            : "agent:main:thread-" + index,
          "Conversation " + index,
          1000 - index,
        ),
      );
      const response = (offset: number) =>
        sessionsListResponse(rows.slice(offset, offset + limit), {
          offset,
          totalCount: rows.length,
          hasMore: offset + limit < rows.length,
          nextOffset: offset + limit < rows.length ? offset + limit : null,
        });
      const gateway = await installMockGateway(page, {
        sessions: rows,
        sessionKey: rows[0]!.key,
        methodResponses: {
          "sessions.list": {
            cases: [
              { match: { offset: limit * 2 }, response: response(limit * 2) },
              { match: { offset: limit }, response: response(limit) },
              { response: response(0) },
            ],
          },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, rows[0]!.key));
      const sidebar = page.locator("openclaw-app-sidebar");
      const more = sidebar.getByRole("button", { name: "Show more", exact: true });
      const olderPage = { offset: limit * 2, group: "" };
      if (retry) {
        await gateway.deferNext("sessions.list", olderPage);
      }
      await more.click();
      await gateway.waitForRequest("sessions.list", { match: { offset: limit, group: "" } });
      await gateway.waitForRequest("sessions.list", { match: olderPage });
      if (retry) {
        await gateway.rejectDeferred("sessions.list", {
          code: "UNAVAILABLE",
          message: "Older sessions temporarily unavailable",
        });
        await sidebar.getByText("Couldn’t load older sessions.", { exact: true }).waitFor();
        expect(await sidebar.locator(".sidebar-recent-session").count()).toBe(7);
        await sidebar.getByRole("button", { name: "Retry", exact: true }).click();
      }
      await sidebar.locator('[data-session-key="agent:main:thread-' + limit * 2 + '"]').waitFor();
      expect(await more.count()).toBe(0);
      expect(await sidebar.locator(".sidebar-recent-session").count()).toBe(8);
    });
  });

  it.each(["none", "category"] as const)(
    "the last open section loads older sessions when scrolled past its end (%s)",
    async (grouping) => {
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const pageSize = 40;
        // The chat pane follows the mocked cursor too; only sidebar pages count here.
        const sidebarOlderPage = { offset: pageSize, source: "sidebar" };
        const rows = Array.from({ length: pageSize + 1 }, (_, index) =>
          sessionRow("agent:main:thread-" + index, "Conversation " + index, 1000 - index),
        );
        const gateway = await installMockGateway(page, {
          sessions: rows,
          sessionKey: rows[0]!.key,
          methodResponses: {
            "sessions.list": {
              cases: [
                {
                  match: { offset: pageSize },
                  response: sessionsListResponse(rows.slice(pageSize), {
                    offset: pageSize,
                    totalCount: rows.length,
                    hasMore: false,
                    nextOffset: null,
                  }),
                },
                {
                  response: sessionsListResponse(rows.slice(0, pageSize), {
                    offset: 0,
                    totalCount: rows.length,
                    hasMore: true,
                    nextOffset: pageSize,
                  }),
                },
              ],
            },
          },
        });
        await page.addInitScript((value) => {
          localStorage.setItem("openclaw:sidebar:sessions:grouping", value);
        }, grouping);
        await page.setViewportSize({ width: 1280, height: 400 });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, rows[0]!.key));
        const sidebar = page.locator("openclaw-app-sidebar");
        await sidebar.getByRole("button", { name: "Show more", exact: true }).waitFor();
        const olderPageRequests = () => gateway.getRequests("sessions.list", sidebarOlderPage);
        const last = sidebar.getByText(`Conversation ${pageSize}`, { exact: true });
        await expect
          .poll(async () => {
            await sidebar
              .locator(".sidebar-shell__body")
              .evaluate((scroller) => scroller.scrollBy(0, 120));
            return last.count();
          })
          .toBe(1);
        expect(await olderPageRequests()).toHaveLength(1);
        expect(await sidebar.getByRole("button", { name: "Show more", exact: true }).count()).toBe(
          0,
        );
      });
    },
  );

  it("pages each custom group from the Gateway on its own", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const design = Array.from({ length: 30 }, (_, index) =>
        sessionRow("agent:main:design-" + index, "Design " + index, 1000 - index, {
          category: "Design",
        }),
      );
      const other = Array.from({ length: 20 }, (_, index) =>
        sessionRow("agent:main:other-" + index, "Other " + index, 990 - index),
      );
      const research = [
        sessionRow("agent:main:research-0", "Research 0", 1, { category: "Research" }),
      ];
      const roster = [...design.slice(0, 20), ...other];
      const page1 = (sessions: unknown[]) =>
        sessionsListResponse(sessions, { hasMore: true, nextOffset: sessions.length });
      const gateway = await installMockGateway(page, {
        sessions: roster,
        sessionKey: other[0]!.key,
        sessionGroups: ["Design", "Research", "Ops"],
        methodResponses: {
          "sessions.list": {
            cases: [
              { match: { group: "Ops" }, response: sessionsListResponse([]) },
              {
                match: { group: "Design" },
                response: sessionsListResponse(design, { totalCount: design.length }),
              },
              { response: page1(roster) },
            ],
          },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, other[0]!.key));
      const sidebar = page.locator("openclaw-app-sidebar");
      const section = (id: string) => sidebar.locator(`[data-session-section="category:${id}"]`);
      const rowsIn = (id: string) => section(id).locator(".sidebar-recent-session");
      const showMore = (id: string) =>
        section(id).getByRole("button", { name: "Show more", exact: true });
      const groupReads = (group: string) =>
        gateway.getRequests("sessions.list", { group, source: "sidebar" });

      await expect.poll(() => rowsIn("Design").count()).toBe(15);
      // A group with no loaded sessions can still read its older ones.
      expect(await rowsIn("Research").count()).toBe(0);
      await showMore("Research").waitFor();

      await showMore("Design").click();
      await expect.poll(() => rowsIn("Design").count()).toBe(20);
      expect(await groupReads("Design")).toEqual([]);

      await gateway.deferNext("sessions.list", { group: "Design" });
      await showMore("Design").click();
      const cancel = section("Design").getByRole("button", { name: "Cancel", exact: true });
      await cancel.click();
      await showMore("Design").click();
      await cancel.waitFor();
      expect(await groupReads("Design")).toHaveLength(1);
      await gateway.resolveDeferred(
        "sessions.list",
        sessionsListResponse(design, { totalCount: design.length }),
      );
      await section("Design").locator('[aria-setsize="30"]').first().waitFor();
      expect(await showMore("Design").count()).toBe(0);
      expect(
        await sidebar.locator('[data-session-section="ungrouped"] [aria-setsize="15"]').count(),
      ).toBeGreaterThan(0);

      await gateway.deferNext("sessions.list", { group: "Research" });
      await showMore("Research").click();
      await gateway.waitForRequest("sessions.list", { match: { group: "Research" } });
      await gateway.rejectDeferred("sessions.list", { code: "UNAVAILABLE", message: "offline" });
      await section("Research")
        .getByText("Couldn’t load older sessions.", { exact: true })
        .waitFor();
      await gateway.deferNext("sessions.list", { group: "Research" });
      await section("Research").getByRole("button", { name: "Retry", exact: true }).click();
      await gateway.resolveDeferred("sessions.list", sessionsListResponse(research));
      await section("Research").getByText("Research 0", { exact: true }).waitFor();
      expect(await groupReads("Research")).toHaveLength(2);

      await showMore("Ops").click();
      await section("Ops").getByText("No more sessions", { exact: true }).waitFor();
      expect(await showMore("Ops").count()).toBe(0);
    });
  });

  it("keeps other groups, focus and the reading position still while one group reads", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const other = Array.from({ length: 16 }, (_, index) =>
        sessionRow(`agent:main:other-${index}`, `Other ${index + 1}`, 1000 - index * 2),
      );
      const coding = Array.from({ length: 4 }, (_, index) =>
        sessionRow(`agent:main:coding-${index}`, `Coding 0${index + 1}`, 999 - index * 2, {
          execNode: "workstation",
        }),
      );
      const roster = [...other.slice(0, 5), ...coding.slice(0, 3)];
      const firstGroupPage = [...roster, ...other.slice(5)];
      const gateway = await installMockGateway(page, {
        sessions: roster,
        sessionKey: coding[0]!.key,
        methodResponses: {
          "sessions.list": {
            cases: [
              {
                match: { group: "", offset: firstGroupPage.length },
                response: sessionsListResponse([coding[3]], { offset: firstGroupPage.length }),
              },
              {
                match: { group: "" },
                response: sessionsListResponse(firstGroupPage, {
                  hasMore: true,
                  nextOffset: firstGroupPage.length,
                }),
              },
              { response: sessionsListResponse(roster, { hasMore: true, nextOffset: 8 }) },
            ],
          },
        },
      });
      await page.setViewportSize({ width: 1280, height: 1000 });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, coding[0]!.key));
      const sidebar = page.locator("openclaw-app-sidebar");
      const other5 = sidebar.locator('[data-session-key="agent:main:other-4"]');
      const coding1 = sidebar.locator('[data-session-key="agent:main:coding-0"]');
      const codingMore = sidebar
        .locator('[data-session-section="work"]')
        .getByRole("button", { name: "Show more", exact: true });
      await sidebar.locator('[data-session-section="work"] .sidebar-session-group-toggle').click();
      await codingMore.waitFor();
      const top = async () => (await coding1.boundingBox())!.y;
      const before = await top();

      await codingMore.focus();
      await page.keyboard.press("Enter");
      await sidebar.locator('[data-session-key="agent:main:coding-3"]').waitFor();
      expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(1);
      expect(await sidebar.locator('[data-session-key="agent:main:other-5"]').count()).toBe(0);
      await expect
        .poll(() =>
          page.evaluate(() =>
            document.activeElement
              ?.closest("[data-session-section]")
              ?.getAttribute("data-session-section"),
          ),
        )
        .toBe("work");

      // Rows Other gained during that read wait behind its own Show more.
      const reads = (await gateway.getRequests("sessions.list")).length;
      await sidebar
        .locator('[data-session-section="ungrouped"]')
        .getByRole("button", { name: "Show more", exact: true })
        .click();
      await sidebar.locator('[data-session-key="agent:main:other-15"]').waitFor();
      expect((await gateway.getRequests("sessions.list")).length).toBe(reads);
      expect(await other5.count()).toBe(1);
    });
  });
});
