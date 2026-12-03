import { expect, it } from "vitest";
import { SIDEBAR_SESSION_ROSTER_LIMIT } from "../../../src/shared/session-list-limits.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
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
  it.each([false, true])("keeps sibling rows while paging Other (retry=%s)", async (retry) => {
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
      const design = sessionRow("agent:main:design", "Icon sizes", 1, { category: "Design" });
      rows[limit] = design;
      const response = (offset: number) =>
        sessionsListResponse(rows.slice(offset, offset + limit), {
          offset,
          totalCount: rows.length,
          hasMore: offset + limit < rows.length,
          nextOffset: offset + limit < rows.length ? offset + limit : null,
        });
      const gateway = await installMockGateway(page, {
        sessions: rows,
        sessionGroups: ["Design"],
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
      const group = sidebar.locator('[data-session-section="ungrouped"]');
      const more = group.getByRole("button", { name: /^Show more/ });
      const sibling = sidebar.locator('[data-session-section="category:Design"]');
      const heading = sibling.getByRole("button", { name: "Design", exact: true });
      await heading.waitFor();
      expect(await heading.getAttribute("aria-expanded")).toBe("false");
      const firstOlderPage = { offset: limit, source: "sidebar" };
      expect(await gateway.getRequests("sessions.list", firstOlderPage)).toHaveLength(0);
      const lastPage = { offset: limit * 2, source: "sidebar" };
      await gateway.deferNext("sessions.list", lastPage);
      await more.click();
      await gateway.waitForRequest("sessions.list", { match: lastPage });
      const heldRow = sibling.getByText(design.label, { exact: true });
      expect(await heldRow.count()).toBe(0);
      await heading.click();
      await expect
        .poll(() => heldRow.isVisible(), {
          message: "Opening Design should reveal its held first page",
        })
        .toBe(true);
      expect(await heading.getAttribute("aria-expanded")).toBe("true");
      if (retry) {
        await gateway.rejectDeferred("sessions.list", {
          code: "UNAVAILABLE",
          message: "Older sessions temporarily unavailable",
        });
        const retryButton = group.getByRole("button", { name: /^Retry/ });
        await retryButton.waitFor();
        expect(await group.locator(".sidebar-recent-session").count()).toBe(7);
        await retryButton.click();
      } else {
        await gateway.resolveDeferred("sessions.list");
      }
      await sidebar.locator('[data-session-key="agent:main:thread-' + limit * 2 + '"]').waitFor();
      expect(await more.count()).toBe(0);
      expect(await group.locator(".sidebar-recent-session").count()).toBe(8);
      expect(await heldRow.isVisible()).toBe(true);
      expect(await group.getByRole("button", { name: /Cancel|Retry/ }).count()).toBe(0);
      expect(await gateway.getRequests("sessions.list", firstOlderPage)).toHaveLength(1);
      expect(await gateway.getRequests("sessions.list", lastPage)).toHaveLength(retry ? 2 : 1);
    });
  });

  it("continues past a hidden flat page when the selected session is outside the roster", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const selected = sessionRow("agent:main:oldest", "Open conversation", 1);
      const pages = [
        sessionRow("agent:main:recent", "Recent conversation", 4),
        sessionRow("agent:main:cron:hidden", "Scheduled run", 3),
        sessionRow("agent:main:older", "Older conversation", 2),
      ];
      const gateway = await installMockGateway(page, {
        sessions: [selected, ...pages],
        sessionKey: selected.key,
        methodResponses: {
          "sessions.list": {
            cases: [
              ...[2, 1, 0].map((offset) => ({
                match: { source: "sidebar", archived: "all", ...(offset ? { offset } : {}) },
                response: sessionsListResponse([pages[offset]!], {
                  offset,
                  totalCount: pages.length,
                  hasMore: offset < 2,
                  nextOffset: offset < 2 ? offset + 1 : null,
                }),
              })),
              { response: sessionsListResponse([selected]) },
            ],
          },
        },
      });
      await page.addInitScript(() => {
        localStorage.setItem("openclaw:sidebar:sessions:grouping", "none");
        localStorage.setItem("openclaw:sidebar:sessions:sort-mode", "people");
        localStorage.setItem("openclaw:sidebar:sessions:status-filter", "all");
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, selected.key));
      const sidebar = page.locator("openclaw-app-sidebar");
      await sidebar
        .locator(`[data-session-key="${selected.key}"] [aria-current="page"]`)
        .getByText(selected.label, { exact: true })
        .waitFor();
      await sidebar.getByText(pages[0]!.label, { exact: true }).waitFor();
      expect(await sidebar.getByText(pages[2]!.label, { exact: true }).count()).toBe(0);
      const reads = (offset: number) =>
        gateway.getRequests("sessions.list", { source: "sidebar", archived: "all", offset });
      const rawKeys = () =>
        evaluateControlUiContext(
          page,
          ({ sessions }, limit) =>
            sessions
              .listSnapshot({
                source: "sidebar",
                agentId: "main",
                archivedFilter: "all",
                rowMode: "sidebar",
                excludeDock: true,
                limit,
                includeDerivedTitles: true,
                includeLastMessage: true,
              })
              .result?.sessions.map(({ key }) => key),
          SIDEBAR_SESSION_ROSTER_LIMIT,
        );
      await expect.poll(rawKeys).toEqual([pages[0]!.key]);
      expect(await reads(1)).toHaveLength(0);
      await sidebar.getByRole("button", { name: "Load more sessions", exact: true }).click();
      await expect.poll(async () => (await reads(1)).length).toBe(1);
      await expect
        .poll(async () => (await reads(2)).length, {
          message: "Missing continuation past the hidden sidebar page",
        })
        .toBe(1);
      await sidebar.getByText(pages[2]!.label, { exact: true }).waitFor();
      expect(await reads(1)).toHaveLength(1);
    });
  });

  it.each([
    ["none", true],
    ["category", false],
  ] as const)(
    "auto-loads at the sidebar end only in flat view (%s)",
    async (grouping, autoLoads) => {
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
        await page.setViewportSize({ width: 1280, height: 600 });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, rows[0]!.key));
        const sidebar = page.locator("openclaw-app-sidebar");
        const more = autoLoads
          ? sidebar.getByRole("button", { name: "Load more sessions", exact: true })
          : sidebar
              .locator('[data-session-section="ungrouped"]')
              .getByRole("button", { name: /^Show more/ });
        await more.waitFor();
        const olderPageRequests = () => gateway.getRequests("sessions.list", sidebarOlderPage);
        expect(await olderPageRequests()).toEqual([]);

        if (autoLoads) {
          // Stop at the local page boundary, before the control that fetches older sessions.
          const showMore = sidebar.getByRole("button", { name: "Show more", exact: true });
          await showMore.evaluate((button) => button.scrollIntoView({ block: "end" }));
          await sidebar
            .locator(`[data-session-section="ungrouped"] [aria-setsize="${pageSize}"]`)
            .first()
            .waitFor();
          expect(await olderPageRequests()).toEqual([]);
        }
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
        // Reveal the rows already held by this section before fetching the next page.
        for (let revealed = 15; revealed < pageSize; revealed += 15) {
          await more.click();
        }
        expect(await olderPageRequests()).toEqual([]);
        await more.click();
        await gateway.waitForRequest("sessions.list", { match: sidebarOlderPage });
      });
    },
  );
});
