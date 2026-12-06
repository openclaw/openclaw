import { expect as expectBrowser } from "playwright/test";
import { expect, it } from "vitest";
import { SIDEBAR_SESSION_ROSTER_LIMIT } from "../../../src/shared/session-list-limits.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { createControlUiSessionRow as sessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { createControlUiE2eContextOptions } from "./control-ui-e2e-suite.test-support.ts";
import { bounds, sessionPage, withSessionPage } from "./session-management.compact.test-support.ts";
import {
  createSessionManagementE2eSuite,
  installMockGateway,
  sessionsListResponse,
  controlUiSessionUrl,
} from "./session-management.test-support.ts";
import { seedSidebarSettings } from "./sidebar-contract.test-support.ts";

const suite = createSessionManagementE2eSuite();
suite.define(() => {
  it("does not request older sessions when Other is closed in the flat sidebar", async () => {
    await withSessionPage(
      suite,
      async (page) => {
        const offset = 16;
        const rows = Array.from({ length: offset + 1 }, (_, i) =>
          sessionRow(`agent:main:thread-${i}`, `Conversation ${i}`, 1000 - i),
        );
        const gateway = await installMockGateway(page, {
          sessions: rows,
          sessionKey: rows[0]!.key,
          methodResponses: {
            "sessions.list": {
              cases: [
                { match: { offset }, response: sessionPage(rows, offset, offset) },
                { response: sessionPage(rows, 0, offset) },
              ],
            },
          },
        });
        await seedSidebarSettings(page, suite.server.baseUrl, { sidebarAgentsMode: "chip" });
        await page.addInitScript(() => {
          localStorage.setItem("openclaw:sidebar:sessions:grouping", "none");
          localStorage.setItem("openclaw:sidebar:sessions:sort-mode", "updated");
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, rows[0]!.key));
        await evaluateControlUiContext(
          page,
          ({ navigation }, entry) => navigation.update({ sidebarEntries: [entry] }),
          `session:${rows[1]!.key}`,
        );
        const sidebar = page.locator("openclaw-app-sidebar");
        const pinned = sidebar
          .locator('[data-session-section="pinned"]')
          .getByText("Conversation 1", { exact: true });
        const other = sidebar.locator('[data-session-section="ungrouped"]');
        const toggle = other.getByRole("button", { name: "Other", exact: true });
        const more = sidebar.getByRole("button", { name: "Show more", exact: true });
        const older = { source: "sidebar", includeGlobal: true, offset };
        await pinned.waitFor();
        await expectBrowser(toggle).toHaveAttribute("aria-expanded", "true");
        await more.waitFor({ state: "attached" });
        await expectBrowser(more).not.toBeInViewport();
        expect(await gateway.getRequests("sessions.list", older)).toEqual([]);

        await toggle.click();
        await expectBrowser(toggle).toHaveAttribute("aria-expanded", "false");
        // Let the real observer see the layout change before counting roster reads.
        await page.evaluate(
          () =>
            new Promise((done) => {
              requestAnimationFrame(() => requestAnimationFrame(done));
            }),
        );
        expect(await gateway.getRequests("sessions.list", older)).toEqual([]);
        await expectBrowser(more).toHaveCount(0);
        await expectBrowser(pinned).toBeVisible();

        await toggle.click();
        await expectBrowser(toggle).toHaveAttribute("aria-expanded", "true");
        await more.scrollIntoViewIfNeeded();
        await gateway.waitForRequest("sessions.list", { match: older });
        await sidebar
          .locator(".sidebar-shell__body")
          .evaluate((el) => el.scrollTo(0, el.scrollHeight));
        await other.getByText(`Conversation ${offset}`, { exact: true }).waitFor();
        expect(await gateway.getRequests("sessions.list", older)).toHaveLength(1);
      },
      { viewport: { width: 1100, height: 500 }, reducedMotion: "reduce" },
    );
  });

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
      rows[1]!.category = "Inbox";
      rows[2]!.category = "Design";
      rows.push(sessionRow("agent:main:older-inbox", "Older Inbox chat", 1, { category: "Inbox" }));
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
      const design = sidebar.locator('[data-session-section="category:Design"]');
      const heading = design.getByRole("button", { name: "Design", exact: true });
      if (!retry) {
        await heading.click();
      }
      // The load control beneath Other must not reveal rows fetched for Inbox.
      const more = sidebar
        .locator('[data-session-section="ungrouped"]')
        .getByRole("button", { name: "Show more", exact: true });
      if (retry) {
        // Child lists share these cursors; keep their competing read ahead of the roster request.
        await gateway.deferNext("sessions.list", { offset: limit * 2, includeGlobal: true });
        await gateway.waitForRequest("sessions.list", {
          match: { offset: limit * 2, includeGlobal: false },
        });
      }
      await more.click();
      await gateway.waitForRequest("sessions.list", {
        match: { offset: limit, includeGlobal: true },
      });
      await gateway.waitForRequest("sessions.list", {
        match: { offset: limit * 2, includeGlobal: true },
      });
      if (retry) {
        await gateway.resolveDeferred("sessions.list", {
          __mockError: { code: "UNAVAILABLE", message: "Older sessions temporarily unavailable" },
        });
        await sidebar
          .getByText("Older sessions temporarily unavailable", { exact: false })
          .waitFor();
        expect(await sidebar.locator(".sidebar-recent-session").count()).toBe(7);
        await more.click();
      }
      await sidebar.locator('[data-session-key="agent:main:thread-' + limit * 2 + '"]').waitFor();
      if (!retry) {
        await heading.click();
      }
      await design.getByText("Conversation 2", { exact: true }).waitFor();
      expect(await design.getByRole("button", { name: "Show more" }).count()).toBe(0);
      expect(await sidebar.getByText("Older Inbox chat", { exact: true }).count()).toBe(0);
      expect(await more.count()).toBe(0);
      expect(await sidebar.locator(".sidebar-session-pagination--roster").count()).toBe(0);
      expect(await sidebar.locator(".sidebar-recent-session").count()).toBe(8);
    });
  });

  it.each([
    ["active", false],
    ["active", true],
    ["all", true],
  ] as const)(
    "keeps locally revealed rows stable during a sibling read (%s, join=%s)",
    async (scope, join) => {
      await withSessionPage(
        suite,
        async (page) => {
          const row = (label: string, category?: string) =>
            sessionRow("agent:main:" + label.toLowerCase().replaceAll(" ", "-"), label, 1, {
              category,
              createdAt: label.startsWith("Late") ? 100 : 1,
            });
          const designs = (n: number, prefix: string) =>
            Array.from({ length: n }, (_, i) => row(prefix + i, "Design"));
          const selected = row("Other 1");
          const first = [selected, row("Inbox 1", "Inbox"), ...designs(24, "Design ")];
          const next = [
            row("Inbox 2", "Inbox"),
            row("Research note", "Research"),
            ...designs(5, "Late "),
          ];
          const rows = [...first, ...next, row("Other 2"), row("Inbox 3", "Inbox")];
          const last = first.length + next.length;
          const gateway = await installMockGateway(page, {
            sessions: rows,
            sessionKey: selected.key,
            methodResponses: {
              "sessions.list": {
                cases: [last, first.length, 0].map((offset) => ({
                  match: offset ? { offset } : {},
                  response: sessionPage(rows, offset, offset ? next.length : first.length),
                })),
              },
            },
          });
          await page.addInitScript((status) => {
            localStorage.setItem("openclaw:sidebar:sessions:status-filter", status);
            localStorage.setItem("openclaw:sidebar:sessions:sort-mode", "created");
            localStorage.setItem("openclaw:sidebar:sessions:collapsed-sections", "[]");
          }, scope);
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, selected.key));
          const sidebar = page.locator("openclaw-app-sidebar");
          const group = (id: string) => sidebar.locator('[data-session-section="' + id + '"]');
          const design = group("category:Design"),
            inbox = group("category:Inbox"),
            other = group("ungrouped"),
            research = group("category:Research");
          const size = (list: typeof design) =>
            list.locator("[aria-setsize]").first().getAttribute("aria-setsize");
          const req = (offset: number) => ({ source: "sidebar", includeGlobal: true, offset });
          await gateway.deferNext("sessions.list", req(first.length));
          await other.getByRole("button", { name: "Show more", exact: true }).click();
          await gateway.waitForRequest("sessions.list", { match: req(first.length) });
          await design.getByRole("button", { name: "Show more", exact: true }).click();
          await expect.poll(() => size(design)).toBe("24");
          if (join) {
            const load = inbox.getByRole("button", { name: "Show more", exact: true });
            expect(await load.isEnabled()).toBe(true);
            await load.click();
          }
          const before = await bounds(other);
          await gateway.deferNext("sessions.list", req(last));
          await gateway.resolveDeferred("sessions.list");
          await gateway.waitForRequest("sessions.list", { match: req(last) });
          expect(await size(design)).toBe("24");
          expect(await sidebar.locator(".sidebar-session-pagination--roster").count()).toBe(0);
          await gateway.resolveDeferred("sessions.list");
          await other.getByText("Other 2", { exact: true }).waitFor();
          if (!join) {
            expect(Math.abs((await bounds(other)).y - before.y)).toBeLessThanOrEqual(1);
          }
          expect(await size(design)).toBe("24");
          expect(await design.getByText("Late 0", { exact: true }).count()).toBe(0);
          expect(await size(inbox)).toBe(join ? "2" : "1");
          expect(await sidebar.locator(".sidebar-session-pagination--roster").count()).toBe(0);
          const refresh = async (full: typeof rows) => {
            await gateway.setMethodResponse("sessions.list", sessionPage(full, 0, full.length));
            await evaluateControlUiContext(page, ({ sessions }) =>
              sessions.refreshList({ agentId: "main", force: true, source: "sidebar" }),
            );
          };
          if (!join) {
            const headings = () =>
              sidebar.locator(".sidebar-session-group-toggle").allTextContents();
            const mounted = await headings();
            // A new response for the same roster must keep both its heading order and its closed group.
            await refresh(rows);
            expect(await headings()).toEqual(mounted);
            expect(await size(design)).toBe("24");
          }
          expect(await research.getByText("Research note", { exact: true }).count()).toBe(0);
          await research
            .getByRole("button", { name: "Research", exact: true, expanded: false })
            .click();
          await research.getByText("Research note", { exact: true }).waitFor();
          await design.getByRole("button", { name: "Show more", exact: true }).click();
          await expect.poll(() => size(design)).toBe("29");
          await design.getByText("Late 0", { exact: true }).waitFor();
          if (!join) {
            await refresh([row("Live arrival", "Inbox"), ...rows]);
            await inbox.getByText("Live arrival", { exact: true }).waitFor();
          }
          for (const offset of [first.length, last]) {
            expect(await gateway.getRequests("sessions.list", req(offset))).toHaveLength(1);
          }
        },
        { viewport: { width: 1280, height: 1700 } },
      ); // Keep the fixture on screen; this measures group membership, not virtual mounts.
    },
  );

  it.each([
    ["none", true],
    ["category", false],
  ] as const)(
    "auto-loads at the sidebar end only in flat view (%s)",
    async (grouping, autoLoads) => {
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const pageSize = 31; // Both flat and grouped views have one held page to reveal.
        // The chat pane follows the mocked cursor too; only sidebar pages count here.
        const sidebarOlderPage = { offset: pageSize, source: "sidebar" };
        const rows = Array.from({ length: pageSize + 1 }, (_, index) =>
          sessionRow("agent:main:thread-" + index, "Conversation " + index, 1000 - index, {
            category: index === pageSize - 1 ? "Research" : "Inbox",
          }),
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
        await page.setViewportSize({ width: 1280, height: 600 });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, rows[0]!.key));
        const sidebar = page.locator("openclaw-app-sidebar");
        const section = sidebar.locator(
          autoLoads
            ? '[data-session-section="ungrouped"]'
            : '[data-session-section="category:Inbox"]',
        );
        const held = section.getByRole("button", { name: "Show more", exact: true });
        const roster = sidebar.locator(".sidebar-session-pagination--roster");
        await held.waitFor();
        expect(await held.count()).toBe(1);
        expect(await roster.locator("button:enabled").count()).toBe(0);
        const olderPageRequests = () => gateway.getRequests("sessions.list", sidebarOlderPage);
        expect(await olderPageRequests()).toEqual([]);

        // Held rows are the first Show more step, without a second actionable footer.
        if (autoLoads) {
          await held.evaluate((button) => button.scrollIntoView({ block: "end" }));
        } else {
          await held.click();
        }
        await section
          .locator(`[aria-setsize="${autoLoads ? pageSize : pageSize - 1}"]`)
          .first()
          .waitFor();
        expect(await olderPageRequests()).toEqual([]);
        const more = autoLoads
          ? roster.getByRole("button", { name: "Show more", exact: true })
          : held;
        await more.scrollIntoViewIfNeeded();
        if (autoLoads) {
          await gateway.waitForRequest("sessions.list", { match: sidebarOlderPage });
          await sidebar.getByText(`Conversation ${pageSize}`, { exact: true }).waitFor();
          await more.waitFor({ state: "detached" });
          return;
        }
        // Let the observer deliver before proving grouped views stay manual.
        await page.evaluate(
          () =>
            new Promise((resolve) => {
              requestAnimationFrame(() => requestAnimationFrame(resolve));
            }),
        );
        expect(await olderPageRequests()).toEqual([]);
        await gateway.deferNext("sessions.list", sidebarOlderPage);
        await more.press("Enter");
        await gateway.waitForRequest("sessions.list", { match: sidebarOlderPage });
        const heading = sidebar.locator(
          '[data-session-section="category:Research"] .sidebar-session-group-toggle',
        );
        await heading.focus();
        await expectBrowser(heading).toBeInViewport({ ratio: 1 });
        await gateway.resolveDeferred("sessions.list");
        await sidebar.locator(".sidebar-session-pagination--roster").waitFor({ state: "detached" });
        await expectBrowser(heading).toBeFocused();
        await expectBrowser(heading).toBeInViewport({ ratio: 1 });
      });
    },
  );
});
