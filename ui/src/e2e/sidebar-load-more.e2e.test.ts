import { expect as expectBrowser } from "playwright/test";
import { expect, it } from "vitest";
import { SIDEBAR_SESSION_ROSTER_LIMIT } from "../../../src/shared/session-list-limits.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { createControlUiSessionRow as sessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { createControlUiE2eContextOptions } from "./control-ui-e2e-suite.test-support.ts";
import { sessionPage, withSessionPage } from "./session-management.compact.test-support.ts";
import {
  createSessionManagementE2eSuite,
  installMockGateway,
  sessionsListResponse,
  controlUiSessionUrl,
} from "./session-management.test-support.ts";
import { sessionPerson } from "./session-ownership-fixtures.test-support.ts";
import { seedSidebarSettings } from "./sidebar-contract.test-support.ts";
import { chooseSidebarOwner } from "./sidebar-session-menu.test-support.ts";

const suite = createSessionManagementE2eSuite();
suite.define(() => {
  it.each([false, true])(
    "only offers group Show more for rows it can reveal (involvingMe=%s)",
    async (involvingMe) => {
      await withSessionPage(
        suite,
        async (page) => {
          const viewer = sessionPerson("profile-ada", "Ada");
          const other = sessionPerson("profile-bob", "Bob");
          const owned = { owner: { actor: viewer }, hiddenFromInvolvingMe: false };
          const inbox = sessionRow("agent:main:inbox-current", "Plan the next release", 100, {
            ...owned,
            category: "Inbox",
          });
          const design = Array.from({ length: 16 }, (_, index) =>
            sessionRow(`agent:main:design-${index}`, `Design draft ${index + 1}`, 90 - index, {
              ...owned,
              category: "Design",
            }),
          );
          const older = sessionRow("agent:main:design-older", "Older design notes", 1, {
            ...owned,
            category: "Design",
          });
          const firstPageSize = 1 + design.length;
          const olderInbox = sessionRow("agent:main:inbox-older", "Earlier release plan", 2, {
            ...owned,
            category: "Inbox",
          });
          const rows = [inbox, ...design, older, ...(involvingMe ? [olderInbox] : [])];
          const olderPage = {
            source: "sidebar",
            offset: firstPageSize,
            includeGlobal: true,
            ...(involvingMe ? { involvingMe: true } : {}),
          };
          const rosterPage = (offset: number, limit: number) => ({
            ...sessionPage(rows, offset, limit),
            owners: [viewer, other],
          });
          const gateway = await installMockGateway(page, {
            sessions: rows,
            sessionKey: inbox.key,
            presenceUsers: [{ id: viewer.id, name: viewer.label, self: true }],
            methodResponses: {
              "sessions.list": {
                cases: [
                  {
                    match: { offset: firstPageSize },
                    response: rosterPage(firstPageSize, rows.length - firstPageSize),
                  },
                  { response: rosterPage(0, firstPageSize) },
                ],
              },
            },
          });
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, inbox.key));
          if (involvingMe) {
            await chooseSidebarOwner(page, "involving-me");
            await gateway.waitForRequest("sessions.list", {
              match: { source: "sidebar", involvingMe: true },
            });
          }
          const sidebar = page.locator("openclaw-app-sidebar");
          const inboxGroup = sidebar.locator('[data-session-section="category:Inbox"]');
          const designGroup = sidebar.locator('[data-session-section="category:Design"]');
          const more = (group: typeof inboxGroup) =>
            group.getByRole("button", { name: "Show more", exact: true });
          await expectBrowser(
            inboxGroup.getByText("Plan the next release", { exact: true }),
          ).toBeVisible();
          await expectBrowser(more(designGroup)).toBeVisible();
          await expectBrowser(more(inboxGroup)).toHaveCount(0);
          await more(designGroup).press("Enter");
          await expectBrowser(
            designGroup.getByText("Design draft 16", { exact: true }),
          ).toBeVisible();
          expect(await gateway.getRequests("sessions.list", olderPage)).toEqual([]);
          await expectBrowser(more(designGroup)).toHaveCount(0);
          const collapse = designGroup.getByRole("button", { name: "Collapse", exact: true });
          await expectBrowser(collapse).toBeFocused();

          const loadOlder = sidebar.getByRole("button", {
            name: "Load more sessions",
            exact: true,
          });
          await gateway.deferNext("sessions.list", olderPage);
          await loadOlder.press("Enter");
          await gateway.waitForRequest("sessions.list", { match: olderPage });
          await expectBrowser(
            sidebar.getByRole("button", { name: "Show more", exact: true }),
          ).toHaveCount(0);
          if (involvingMe) {
            await collapse.press("Enter");
          }
          await gateway.resolveDeferred("sessions.list");
          const olderDesign = designGroup.getByText("Older design notes", { exact: true });
          if (involvingMe) {
            await expectBrowser(
              inboxGroup.getByText("Earlier release plan", { exact: true }),
            ).toBeVisible();
            await expectBrowser(olderDesign).toHaveCount(0);
            await expectBrowser(more(designGroup)).toBeFocused();
            await more(designGroup).press("Enter");
          } else {
            await expectBrowser(sidebar.locator(".sidebar-recent-sessions")).toBeFocused();
          }
          await expectBrowser(olderDesign).toBeVisible();
          await expectBrowser(inboxGroup.locator(".sidebar-recent-session")).toHaveCount(
            involvingMe ? 2 : 1,
          );
          await expectBrowser(loadOlder).toHaveCount(0);
          expect(await gateway.getRequests("sessions.list", olderPage)).toHaveLength(1);
        },
        { viewport: { width: 1280, height: 1050 }, colorScheme: "dark" },
      );
    },
  );

  it("shows a loaded working child once with its idle parent expanded or collapsed", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 800 } }, async ({ page }) => {
      const parent = sessionRow("agent:main:dashboard:parent", "Review notes", 2);
      const child = sessionRow("agent:main:dashboard:child", "Release checklist", 1, {
        parentSessionKey: parent.key,
        hasActiveRun: true,
        status: "running",
      });
      await installMockGateway(page, {
        sessionKey: parent.key,
        sessions: [{ ...parent, childSessions: [child.key] }, child],
      });
      const original = controlUiSessionUrl(suite.server.baseUrl, parent.key);
      await page.goto(original);
      const bar = page.locator("openclaw-app-sidebar");
      const disclosure = bar.locator(`[data-child-session-toggle="${parent.key}"]`);
      const working = bar.locator(`[data-session-key="${child.key}"]`);
      const pulse = bar.getByRole("button", { name: "Running sessions" });
      await disclosure.click();
      await expectBrowser(working).toHaveClass(/sidebar-recent-session--child/);
      for (const expanded of [true, false]) {
        if (!expanded) {
          await disclosure.click();
          await expectBrowser(working).toHaveCount(0);
        }
        await pulse.click();
        await expectBrowser(bar.locator("[data-session-key]")).toHaveCount(1);
        await expectBrowser(working).toBeVisible();
        expect(page.url()).toBe(original);
        if (expanded) {
          await pulse.click();
          await expectBrowser(disclosure).toHaveAttribute("aria-expanded", "true");
        }
      }
      await working.locator(".sidebar-recent-session__link").click();
      await expectBrowser(page).toHaveURL(controlUiSessionUrl(suite.server.baseUrl, child.key));
    });
  });

  it("waits for Show more when Running sessions empties an ungrouped page", async () => {
    await withSessionPage(suite, async (page) => {
      const offset = SIDEBAR_SESSION_ROSTER_LIMIT;
      const rows = Array.from({ length: offset + 1 }, (_, i) =>
        sessionRow(`agent:main:thread-${i}`, `Conversation ${i}`, 1000 - i, {
          hasActiveRun: i === offset,
          status: i === offset ? "running" : "done",
        }),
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
      await page.addInitScript(() =>
        localStorage.setItem("openclaw:sidebar:sessions:grouping", "none"),
      );
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, rows[0]!.key));
      const sidebar = page.locator("openclaw-app-sidebar");
      await sidebar.getByText("Conversation 1", { exact: true }).waitFor();
      const older = { source: "sidebar", offset };
      expect(await gateway.getRequests("sessions.list", older)).toHaveLength(0);
      await sidebar.getByRole("button", { name: "Running sessions" }).click();
      const more = sidebar.getByRole("button", { name: "Show more", exact: true });
      await expectBrowser(more).toBeInViewport();
      await page.evaluate(
        () =>
          new Promise<void>((done) => {
            requestAnimationFrame(() => requestAnimationFrame(() => done()));
          }),
      );
      expect(await gateway.getRequests("sessions.list", older)).toHaveLength(0);
      await more.click();
      await sidebar.getByText(`Conversation ${offset}`, { exact: true }).waitFor();
      expect(await gateway.getRequests("sessions.list", older)).toHaveLength(1);
    });
  });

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

  it.each(["filtered", "legacy", "retry"])("gets past hidden-only pages (%s)", async (mode) => {
    const retry = mode === "retry";
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const limit = SIDEBAR_SESSION_ROSTER_LIMIT;
      const rows = Array.from({ length: limit * 2 + 1 }, (_, index) =>
        sessionRow(
          index >= 22 && index < limit * 2
            ? (index % 2 ? "agent:main:cron:hidden-" : "agent:main:subagent:hidden-") + index
            : "agent:main:thread-" + index,
          "Conversation " + index,
          1000 - index,
        ),
      );
      rows[1]!.category = "Inbox";
      for (const row of rows.slice(2, 18)) {
        row.category = "Design";
      }
      rows.push(sessionRow("agent:main:older-inbox", "Older Inbox chat", 1, { category: "Inbox" }));
      const visible = [...rows.slice(0, 22), ...rows.slice(limit * 2)];
      const gateway = await installMockGateway(page, {
        featureCapabilities: mode === "filtered" ? ["session-list-exclude-subagent-keys"] : [],
        sessions: rows,
        sessionKey: rows[0]!.key,
        methodResponses: {
          "sessions.list": {
            cases: [
              {
                match: { excludeSubagentKeys: true, excludeCronKeys: true },
                response: sessionPage(visible, 0, limit),
              },
              ...[limit, limit * 2].map((offset) => ({
                match: { offset },
                response: sessionPage(rows, offset, limit),
              })),
              { response: sessionPage(rows, 0, limit) },
            ],
          },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, rows[0]!.key));
      const sidebar = page.locator("openclaw-app-sidebar");
      const design = sidebar.locator('[data-session-section="category:Design"]');
      const heading = design.getByRole("button", { name: "Design", exact: true });
      await heading.click();
      await expectBrowser(heading).toHaveAttribute("aria-expanded", "false");
      const more = sidebar.getByRole("button", { name: "Load more sessions", exact: true });
      if (retry) {
        await gateway.deferNext("sessions.list", { offset: limit * 2, includeGlobal: true });
        await gateway.waitForRequest("sessions.list", {
          match: { offset: limit * 2, includeGlobal: false },
        });
      }
      const reads = () => gateway.getRequests("sessions.list", { includeGlobal: true });
      const before = (await reads()).length;
      await more.click();
      if (mode !== "filtered") {
        await gateway.waitForRequest("sessions.list", {
          match: { offset: limit * 2, includeGlobal: true },
        });
      }
      if (retry) {
        await gateway.resolveDeferred("sessions.list", {
          __mockError: { code: "UNAVAILABLE", message: "Older sessions temporarily unavailable" },
        });
        await sidebar
          .getByText("Older sessions temporarily unavailable", { exact: false })
          .waitFor();
        await expectBrowser(heading).toHaveAttribute("aria-expanded", "false");
        await heading.click();
        await expectBrowser(design.locator("[aria-setsize]").first()).toHaveAttribute(
          "aria-setsize",
          "15",
        );
        await heading.click();
        await more.click();
      }
      await sidebar.locator('[data-session-key="agent:main:thread-' + limit * 2 + '"]').waitFor();
      await expectBrowser(sidebar.getByText("Older Inbox chat", { exact: true })).toBeAttached();
      const requests = (await reads()).slice(before).map(({ params }) => params);
      if (mode === "filtered") {
        expect(requests).toEqual([
          expect.objectContaining({ excludeSubagentKeys: true, excludeCronKeys: true }),
        ]);
      } else {
        const offsets = retry ? [limit, limit * 2, limit * 2] : [limit, limit * 2];
        expect(requests).toMatchObject(offsets.map((offset) => ({ offset })));
      }
      await expectBrowser(heading).toHaveAttribute("aria-expanded", "false");
      await heading.click();
      await expectBrowser(design.locator("[aria-setsize]").first()).toHaveAttribute(
        "aria-setsize",
        "15",
      );
      await expectBrowser(
        design.getByRole("button", { name: "Show more", exact: true }),
      ).toBeAttached();
      await expectBrowser(sidebar.locator(".sidebar-session-pagination--roster")).toHaveCount(0);
    });
  });

  it.each([
    ["none", true],
    ["category", false],
  ] as const)(
    "auto-loads at the sidebar end only in flat view (%s)",
    async (grouping, autoLoads) => {
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const pageSize = 31;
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
        const more = roster.getByRole("button", {
          name: autoLoads ? "Show more" : "Load more sessions",
          exact: true,
        });
        await more.scrollIntoViewIfNeeded();
        if (autoLoads) {
          await gateway.waitForRequest("sessions.list", { match: sidebarOlderPage });
          await sidebar.getByText(`Conversation ${pageSize}`, { exact: true }).waitFor();
          await more.waitFor({ state: "detached" });
          return;
        }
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
