import { expect, it } from "vitest";
import {
  CHILD_SESSION_ROSTER_PAGE_SIZE,
  childSessionListQuery,
} from "../lib/sessions/child-session-data.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import {
  controlUiSessionUrl,
  installMockGateway,
  pauseVirtualClock,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow as sessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Session list row events" });

suite.define(() => {
  it.each([
    ["chat", ".chat-thread"],
    ["sessions", ".session-list"],
    ["dashboards", "[data-dashboard-session]"],
  ])(
    "updates held rows on %s without any mounted caller refetching a list",
    async (route, selector) => {
      await suite.withPage({ locale: "en-US", serviceWorkers: "block" }, async ({ page }) => {
        const key = "agent:main:row-events";
        const mainKey = "agent:main:main";
        const initialPreview = "Initial roster preview";
        const row = sessionRow(key, "Initial roster title", Date.now(), {
          agentId: "main",
          parentSessionKey: mainKey,
          childOwnerSessionKeys: [mainKey],
          boardFace: "dashboard",
          hasBoard: true,
          lastMessagePreview: initialPreview,
          snapshotAt: Date.now(),
        });
        const main = sessionRow(mainKey, "Main conversation", row.updatedAt - 2, {
          agentId: "main",
          isMain: true,
          childSessions: [key],
          childOwnerSessionKeys: [],
          hasBoard: false,
          lastMessagePreview: "Main roster preview",
          ancestorRevision: "main-row-revision",
          snapshotAt: row.updatedAt,
        });
        const tail = sessionRow(
          "agent:main:gallery-tail",
          "Second gallery page",
          row.updatedAt - 1,
          { agentId: "main", boardFace: "dashboard", hasBoard: true },
        );
        const list = (sessions: (typeof row)[], hasMore = false) => ({
          ts: row.updatedAt,
          path: "",
          count: sessions.length,
          totalCount: hasMore ? 2 : sessions.length,
          defaults: { contextTokens: null, model: null, modelProvider: null },
          sessions,
          hasMore,
          nextOffset: hasMore ? 1 : null,
        });
        const gateway = await installMockGateway(page, {
          sessionKey: key,
          sessions: [row, main, tail],
          historyMessages: [{ role: "assistant", content: "Synthetic conversation" }],
          methodResponses: {
            "board.get": { sessionKey: key, revision: 1, tabs: [], widgets: [] },
            "sessions.list": {
              cases: [
                { match: { hasBoard: true, offset: 1 }, response: list([tail]) },
                { match: { hasBoard: true }, response: list([row], true) },
                { response: list([row, main, tail]) },
              ],
            },
          },
        });
        await page.goto(
          route === "chat"
            ? controlUiSessionUrl(suite.server.baseUrl, key)
            : `${suite.server.baseUrl}${route}`,
        );
        const foreground = page.locator(selector);
        await foreground.first().waitFor();
        if (route === "dashboards") {
          await expect.poll(() => foreground.count()).toBe(2);
        }
        const sidebarShown = route !== "dashboards";
        const sidebarRow = page.locator(`openclaw-app-sidebar [data-session-key="${key}"]`).first();
        const childLists: ReturnType<typeof childSessionListQuery>[] = [];
        if (sidebarShown) {
          await expect.poll(() => sidebarRow.textContent()).toContain("Initial roster title");
          await gateway.waitForRequest("sessions.list", { match: { spawnedBy: mainKey } });
          childLists.push(childSessionListQuery(mainKey, CHILD_SESSION_ROSTER_PAGE_SIZE));
        }
        if (route === "chat") {
          await gateway.waitForRequest("sessions.list", { match: { spawnedBy: key } });
          childLists.push(childSessionListQuery(key, CHILD_SESSION_ROSTER_PAGE_SIZE));
        }
        if (childLists.length > 0) {
          await expect
            .poll(() =>
              evaluateControlUiContext(
                page,
                ({ sessions }, scopes) =>
                  scopes.every((scope) => {
                    const { result, loading, error, readSucceeded } = sessions.listSnapshot(scope);
                    return result !== null && !loading && error === null && readSucceeded === true;
                  }),
                childLists,
              ),
            )
            .toBe(true);
        }
        await page.clock.install();
        await pauseVirtualClock(page);
        const before = await gateway.getRequests("sessions.list");
        expect(before.length).toBeGreaterThan(0);
        const now = await page.evaluate(() => Date.now());
        const patch = (title: string, at: number, preview = initialPreview) => ({
          agentId: "main",
          sessionKey: key,
          reason: "patch",
          session: {
            ...row,
            label: title,
            displayName: title,
            lastMessagePreview: preview,
            updatedAt: at,
            snapshotAt: at,
          },
        });
        await gateway.emitGatewayEvent("sessions.changed", {
          ...patch("Updated by certified event", now, "Updated roster preview"),
          ancestorSessions: [{ ...main, snapshotAt: now }],
        });
        await page.clock.runFor(500);
        if (sidebarShown) {
          await expect.poll(() => sidebarRow.textContent()).toContain("Updated by certified event");
        }
        if (route !== "chat") {
          await expect
            .poll(() => foreground.first().textContent())
            .toContain("Updated by certified event");
        }
        await gateway.emitGatewayEvent("sessions.changed", {
          ...patch("Updated with held ancestor", now + 500),
          ancestorSessions: [],
          ancestorSessionRefs: [
            {
              key: mainKey,
              sessionId: main.sessionId,
              revision: "main-row-revision",
              snapshotAt: now + 500,
            },
          ],
        });
        await page.clock.runFor(59_499);
        await expect
          .poll(() => (sidebarShown ? sidebarRow : foreground.first()).textContent())
          .toContain("Updated with held ancestor");
        expect(await gateway.getRequests("sessions.list")).toEqual(before);
      });
    },
  );
});
