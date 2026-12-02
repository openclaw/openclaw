import { expect, it } from "vitest";
import { SIDEBAR_SESSION_ROSTER_LIMIT } from "../../../src/shared/session-list-limits.ts";
import { controlUiBundledSettingsStorageKey } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow as sessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { agentRoster } from "./agent-roster.test-support.ts";
import { createControlUiE2eContextOptions } from "./control-ui-e2e-suite.test-support.ts";
import {
  createSessionManagementE2eSuite,
  installMockGateway,
  sessionsListResponse,
  controlUiSessionUrl,
} from "./session-management.test-support.ts";
import {
  chooseSidebarMenuOption,
  closeSidebarMenu,
  openSidebarMenu,
} from "./sidebar-session-menu.test-support.ts";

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

  it.each(["none", "project"] as const)(
    "scrolling past the end loads older sessions only in the flat list (%s)",
    async (grouping) => {
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const pageSize = 40;
        // The chat pane follows the mocked cursor too; only sidebar pages count here.
        const sidebarOlderPage = { offset: pageSize, source: "sidebar" };
        // In a project, the older page's newest-created row would sort above the reader.
        const rows = Array.from({ length: pageSize + 1 }, (_, index) =>
          sessionRow("agent:main:thread-" + index, "Conversation " + index, 1000 - index, {
            createdAt: index === pageSize ? 2000 : 1000 - index,
            deviceFolder: { deviceId: "runner", path: "/repos/alpha" },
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
          if (value === "project") {
            localStorage.setItem("openclaw:sidebar:sessions:sort-mode", "created");
          }
        }, grouping);
        await page.setViewportSize({ width: 1280, height: 400 });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, rows[0]!.key));
        const sidebar = page.locator("openclaw-app-sidebar");
        await sidebar.getByRole("button", { name: "Show more", exact: true }).waitFor();
        const olderPageRequests = () => gateway.getRequests("sessions.list", sidebarOlderPage);
        const list = sidebar.locator(".sidebar-shell__body");
        if (grouping === "project") {
          for (let step = 0; step < 40; step += 1) {
            await list.evaluate((element) => element.scrollBy(0, 120));
            await page.waitForTimeout(50);
          }
          expect(await olderPageRequests()).toHaveLength(0);
          return;
        }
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

      // A group its own read shows is empty follows Hide empty groups, here while filtering.
      await showMore("Ops").click();
      await expect.poll(() => section("Ops").count()).toBe(0);
    });
  });

  it("hides a group the Gateway shows is empty when empty groups always hide", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const anchor = sessionRow("agent:main:anchor", "Anchor", 1000);
      await page.addInitScript(() =>
        localStorage.setItem("openclaw:sidebar:sessions:hide-empty-groups", "true"),
      );
      await installMockGateway(page, {
        sessions: [anchor],
        sessionKey: anchor.key,
        sessionGroups: ["Empty"],
        methodResponses: {
          "sessions.list": {
            cases: [
              { match: { group: "Empty" }, response: sessionsListResponse([], { totalCount: 0 }) },
              { response: sessionsListResponse([anchor], { hasMore: true, nextOffset: 1 }) },
            ],
          },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, anchor.key));
      const empty = page.locator('openclaw-app-sidebar [data-session-section="category:Empty"]');
      await empty.getByRole("button", { name: "Show more", exact: true }).click();
      await expect.poll(() => empty.count()).toBe(0);
    });
  });

  it("keeps a row one group revealed when another group's read lands later", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const row = (group: string, index: number) =>
        sessionRow(`agent:main:${group}-${index}`, `${group} ${index}`, 100 - index, {
          category: group,
        });
      const roster = [row("Design", 0), row("Research", 0)];
      const gateway = await installMockGateway(page, {
        sessions: roster,
        sessionKey: roster[0]!.key,
        sessionGroups: ["Design", "Research"],
        methodResponses: {
          "sessions.list": {
            cases: [{ response: sessionsListResponse(roster, { hasMore: true, nextOffset: 2 }) }],
          },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, roster[0]!.key));
      const sidebar = page.locator("openclaw-app-sidebar");
      const section = (id: string) => sidebar.locator(`[data-session-section="category:${id}"]`);
      for (const group of ["Design", "Research"]) {
        await gateway.deferNext("sessions.list", { group });
        await section(group).getByRole("button", { name: "Show more", exact: true }).click();
        await gateway.waitForRequest("sessions.list", { match: { group } });
      }
      for (const [index, group] of ["Design", "Research"].entries()) {
        await gateway.resolveDeferred(
          "sessions.list",
          sessionsListResponse([roster[index], row(group, 1)]),
          { match: { group } },
        );
        await section(group).getByText(`${group} 1`, { exact: true }).waitFor();
      }
      expect(await section("Design").getByText("Design 1", { exact: true }).count()).toBe(1);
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

  it.each(["Legacy", "Research"])("reaches a saved group through Other (%s)", async (group) => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const anchor = sessionRow("agent:main:anchor", "Anchor", 1000);
      const legacy = sessionRow("agent:main:legacy", "Earlier research", 900, {
        category: group,
      });
      await page.addInitScript(
        (hide) =>
          hide && localStorage.setItem("openclaw:sidebar:sessions:hide-empty-groups", "true"),
        group === "Research",
      );
      await installMockGateway(page, {
        sessions: [anchor],
        sessionKey: anchor.key,
        sessionGroups: group === "Research" ? [group] : undefined,
        methodResponses: {
          "sessions.list": {
            cases: [
              { match: { group: "" }, response: sessionsListResponse([anchor]) },
              { match: { offset: 1 }, response: sessionsListResponse([legacy], { offset: 1 }) },
              {
                response: sessionsListResponse([anchor], {
                  hasMore: true,
                  nextOffset: 1,
                  totalCount: 2,
                }),
              },
            ],
          },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, anchor.key));
      const sidebar = page.locator("openclaw-app-sidebar");
      const more = (id: string) =>
        sidebar
          .locator(`[data-session-section="${id}"]`)
          .getByRole("button", { name: "Show more", exact: true });
      await more("ungrouped").click();
      if (group === "Research") {
        await sidebar.getByText("No more sessions", { exact: true }).waitFor();
        await more("category:Research").click();
      }
      await sidebar
        .locator(`[data-session-section="category:${group}"]`)
        .getByText("Earlier research", { exact: true })
        .waitFor();
    });
  });

  it("keeps sibling projects and their rows still while one project reads", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const project = (name: string, count: number, from = 0) =>
        Array.from({ length: count }, (_, index) =>
          sessionRow(`agent:main:${name}-${from + index}`, `${name} ${from + index}`, 900 - index, {
            createdAt: 500 - from - index,
            deviceFolder: { deviceId: "runner", path: `/repos/${name}` },
          }),
        );
      const roster = [...project("alpha", 3), ...project("gamma", 15), ...project("zeta", 15)];
      const older = [
        ...project("beta", 1),
        ...project("alpha", 1, 3).map((row) => Object.assign(row, { createdAt: 999 })),
        ...project("gamma", 1, 15),
      ];
      await installMockGateway(page, {
        sessions: roster,
        sessionKey: "agent:main:gamma-0",
        methodResponses: {
          "sessions.list": {
            cases: [
              {
                match: { offset: roster.length },
                response: sessionsListResponse(older, { offset: roster.length }),
              },
              {
                response: sessionsListResponse(roster, {
                  hasMore: true,
                  nextOffset: roster.length,
                }),
              },
            ],
          },
        },
      });
      await page.addInitScript(() => {
        localStorage.setItem("openclaw:sidebar:sessions:grouping", "project");
        localStorage.setItem("openclaw:sidebar:sessions:sort-mode", "created");
      });
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, "agent:main:gamma-0"));
      const sidebar = page.locator("openclaw-app-sidebar");
      const section = (name: string) =>
        sidebar.locator(`[data-session-section="project:/repos/${name}"]`);
      const keys = (name: string) =>
        section(name)
          .locator("[data-session-key]")
          .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-session-key")));
      const selected = sidebar.locator('[data-session-key="agent:main:gamma-0"]');
      const more = section("gamma").getByRole("button", { name: "Show more", exact: true });
      await more.waitFor();
      const alpha = await keys("alpha");
      await more.scrollIntoViewIfNeeded();
      const top = (await selected.boundingBox())!.y;

      await more.click();
      await section("gamma").locator('[data-session-key="agent:main:gamma-15"]').waitFor();
      await expect.poll(async () => (await selected.boundingBox())!.y).toBeCloseTo(top, 0);
      await sidebar.locator(".sidebar-shell__body").evaluate((scroller) => scroller.scrollTo(0, 0));
      await section("beta").getByText("beta 0", { exact: true }).waitFor();
      expect(await keys("alpha")).toEqual(alpha);
      // Rows held for Alpha stay reachable after the grouping changes.
      await openSidebarMenu(page);
      await chooseSidebarMenuOption(page, "Group by", "None");
      await closeSidebarMenu(page);
      await sidebar.locator('[data-session-key="agent:main:alpha-3"]').waitFor();
    });
  });

  it.each(["filter", "agent"])(
    "drops a group's failed read when the %s changes",
    async (change) => {
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const main = sessionRow("agent:main:main", "Main", 1000);
        const writer = sessionRow("agent:writer:notes", "Writer notes", 1000, {
          agentId: "writer",
        });
        const archived = sessionRow("agent:main:archived", "Archived notes", 900, {
          archived: true,
          category: "Research",
        });
        const gateway = await installMockGateway(page, {
          sessions: [main],
          sessionKey: main.key,
          sessionGroups: ["Research"],
          methodResponses: {
            "agents.list": agentRoster({ main: "Main", writer: "Writer" }, "main", "per-sender"),
            "sessions.list": {
              cases: [
                { match: { archived: true }, response: sessionsListResponse([archived]) },
                {
                  match: { agentId: "writer" },
                  response: sessionsListResponse([writer], { hasMore: true, nextOffset: 1 }),
                },
                { response: sessionsListResponse([main], { hasMore: true, nextOffset: 1 }) },
              ],
            },
          },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, main.key));
        const sidebar = page.locator("openclaw-app-sidebar");
        const research = sidebar.locator('[data-session-section="category:Research"]');
        const failure = research.getByText("Couldn’t load older sessions.", { exact: true });
        await gateway.deferNext("sessions.list", { group: "Research" });
        await research.getByRole("button", { name: "Show more", exact: true }).click();
        await gateway.waitForRequest("sessions.list", { match: { group: "Research" } });
        await gateway.rejectDeferred("sessions.list", { code: "UNAVAILABLE", message: "offline" });
        await failure.waitFor();

        if (change === "agent") {
          await sidebar.getByRole("button", { name: /Switch agent/ }).click();
          await sidebar.locator('[data-value="agent:writer"]').click();
          await sidebar.locator(`[data-session-key="${writer.key}"]`).waitFor();
        } else {
          await page.getByRole("button", { name: /^Filter & sort · /, exact: true }).click();
          await chooseSidebarMenuOption(page, "Status", "Archived");
          await closeSidebarMenu(page);
          await research.getByText("Archived notes", { exact: true }).waitFor();
        }
        expect(await failure.count()).toBe(0);
        expect(await research.getByRole("button", { name: "Retry", exact: true }).count()).toBe(0);
      });
    },
  );

  it.each([false, true])(
    "loads past a hidden-only first page in a short flat list (pin=%s)",
    async (pinned) => {
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const limit = SIDEBAR_SESSION_ROSTER_LIMIT;
        const hidden = Array.from({ length: limit - Number(pinned) }, (_, index) =>
          sessionRow("agent:main:cron:hidden-" + index, "Hidden " + index, 1000 - index),
        );
        const pin = sessionRow("agent:main:pinned", "Current conversation", 2000);
        const visible = sessionRow("agent:main:thread-visible", "Visible conversation", 1);
        await installMockGateway(page, {
          methodResponses: {
            "sessions.list": {
              cases: [
                {
                  match: { offset: limit },
                  response: sessionsListResponse([visible], { offset: limit }),
                },
                {
                  response: sessionsListResponse(pinned ? [pin, ...hidden] : hidden, {
                    hasMore: true,
                    nextOffset: limit,
                  }),
                },
              ],
            },
          },
        });
        await page.addInitScript(
          ({ key, pins }) => {
            localStorage.setItem("openclaw:sidebar:sessions:grouping", "none");
            localStorage.setItem(key, JSON.stringify({ railShortcuts: pins }));
          },
          {
            key: controlUiBundledSettingsStorageKey(suite.server.baseUrl),
            pins: pinned ? [`session:${pin.key}`] : [],
          },
        );
        await page.goto(`${suite.server.baseUrl}chat`);
        await page.getByText("Visible conversation", { exact: true }).waitFor();
      });
    },
  );

  it.each(["cancel", "scroll", "join"])("holds a late reply's rows after %s", async (step) => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const row = (name: string, index: number) =>
        sessionRow(`agent:main:${name}-${index}`, `${name} ${index}`, 900 - index, {
          deviceFolder: { deviceId: "runner", path: `/repos/${name}` },
        });
      const gammaRows = Array.from({ length: 15 }, (_, index) => row("gamma", index));
      const roster = [row("alpha", 0), ...gammaRows];
      const gateway = await installMockGateway(page, {
        sessions: roster,
        sessionKey: gammaRows[0]!.key,
        methodResponses: {
          "sessions.list": sessionsListResponse(roster, { hasMore: true, nextOffset: 16 }),
        },
      });
      await page.addInitScript(() => {
        localStorage.setItem("openclaw:sidebar:sessions:grouping", "project");
      });
      await page.setViewportSize({ width: 1280, height: 300 });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, gammaRows[0]!.key));
      const sidebar = page.locator("openclaw-app-sidebar");
      const project = (name: string) =>
        sidebar.locator(`[data-session-section="project:/repos/${name}"]`);
      await gateway.deferNext("sessions.list", { offset: 16 });
      await project("gamma").getByRole("button", { name: "Show more", exact: true }).click();
      if (step === "cancel") {
        await project("gamma").getByRole("button", { name: "Cancel", exact: true }).click();
      }
      if (step === "join") {
        await project("alpha").getByRole("button", { name: "Show more", exact: true }).click();
      }
      const list = sidebar.locator(".sidebar-shell__body");
      await list.evaluate((el) => el.scrollBy(0, -1e4));
      await gateway.resolveDeferred(
        "sessions.list",
        sessionsListResponse([row("alpha", 1), row("beta", 0), row("gamma", 15)], {
          offset: 16,
        }),
      );
      const alpha = sidebar.getByText("alpha 1", { exact: true });
      if (step === "join") {
        await alpha.waitFor();
        return;
      }
      await project("beta").waitFor({ state: "attached" });
      expect(await alpha.count()).toBe(0);
      await page.waitForTimeout(300);
      expect(await list.evaluate((el) => el.scrollTop)).toBe(0);
      if (step === "cancel") {
        await project("alpha").getByRole("button", { name: "Show more", exact: true }).click();
        await alpha.waitFor();
      }
    });
  });

  it("keeps a group collapsed when its pending read lands", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const other = Array.from({ length: 21 }, (_, index) =>
        sessionRow(`agent:main:other-${index}`, `Other ${index}`, 1000 - index),
      );
      const roster = other.slice(0, 20);
      const gateway = await installMockGateway(page, {
        sessions: roster,
        sessionKey: roster[0]!.key,
        methodResponses: {
          "sessions.list": sessionsListResponse(roster, { hasMore: true, nextOffset: 20 }),
        },
      });
      await page.setViewportSize({ width: 1280, height: 1200 });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, roster[0]!.key));
      const sidebar = page.locator("openclaw-app-sidebar");
      const more = sidebar.getByRole("button", { name: "Show more", exact: true });
      const rows = sidebar.locator('[data-session-section="ungrouped"] .sidebar-recent-session');
      await more.click();
      await expect.poll(() => rows.count()).toBe(20);
      await gateway.deferNext("sessions.list", { group: "" });
      await more.click();
      await sidebar.getByRole("button", { name: "Collapse", exact: true }).click();
      await expect.poll(() => rows.count()).toBe(15);
      await gateway.resolveDeferred("sessions.list", sessionsListResponse(other));
      await sidebar
        .getByRole("button", { name: "Cancel", exact: true })
        .waitFor({ state: "detached" });
      await page.waitForTimeout(500);
      expect(await rows.count()).toBe(15);
    });
  });
});
