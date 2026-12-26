import { expect, it } from "vitest";
import {
  childSessionListQuery,
  CHILD_SESSION_ROSTER_PAGE_SIZE,
} from "../lib/sessions/child-session-data.ts";
import {
  evaluateControlUiContext,
  getControlUiContextHandle,
} from "../test-helpers/control-ui-e2e-context.ts";
import {
  controlUiE2eWaitTimeoutMs,
  waitForControlUiInitialRoster,
} from "../test-helpers/control-ui-e2e-readiness.ts";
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
    { route: "chat", selector: ".chat-thread", reconnect: false },
    { route: "chat", selector: ".chat-thread", reconnect: true },
    { route: "sessions", selector: ".session-list", reconnect: false },
    { route: "dashboards", selector: "[data-dashboard-session]", reconnect: false },
  ])(
    "updates held rows on $route without any mounted caller refetching a list (reconnect=$reconnect)",
    async ({ route, selector, reconnect }) => {
      await suite.withPage({ locale: "en-US", serviceWorkers: "block" }, async ({ page }) => {
        // The mock heartbeat and client watchdog must share the clock before either starts.
        await page.clock.install();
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
        if (sidebarShown) {
          await expect.poll(() => sidebarRow.textContent()).toContain("Initial roster title");
        }
        const childQueries = [
          ...(sidebarShown ? [childSessionListQuery(mainKey, CHILD_SESSION_ROSTER_PAGE_SIZE)] : []),
          ...(route === "chat" ? [childSessionListQuery(key, CHILD_SESSION_ROSTER_PAGE_SIZE)] : []),
        ];
        const admittedChildren = () =>
          evaluateControlUiContext(
            page,
            (app, queries) =>
              queries.map((query) => {
                const snapshot = app.sessions.listSnapshot(query);
                return (
                  snapshot.readSucceeded === true &&
                  !snapshot.loading &&
                  snapshot.error === null &&
                  snapshot.result !== null
                );
              }),
            childQueries,
          );
        await expect
          .poll(admittedChildren, { timeout: controlUiE2eWaitTimeoutMs })
          .toEqual(childQueries.map(() => true));
        if (reconnect) {
          const priorConnections = (await gateway.getRequests("connect")).length;
          const priorChildReads = await Promise.all(
            [mainKey, key].map(
              async (spawnedBy) =>
                (await gateway.getRequests("sessions.list", { spawnedBy })).length,
            ),
          );
          await gateway.deferNext("sessions.list", { spawnedBy: mainKey });
          await gateway.deferNext("sessions.list", { spawnedBy: key });
          await gateway.closeLatest(1012, "Reconnect fixture");
          await gateway.waitForRequest("connect", { after: priorConnections });
          await waitForControlUiInitialRoster(page);
          // Request history survives reconnect; it cannot prove the new windows are admitted.
          await gateway.waitForRequest("sessions.list", { match: { spawnedBy: mainKey } });
          await gateway.waitForRequest("sessions.list", { match: { spawnedBy: key } });
          await Promise.all(
            [mainKey, key].map((spawnedBy, index) =>
              gateway.waitForRequest("sessions.list", {
                match: { spawnedBy },
                after: priorChildReads[index],
              }),
            ),
          );
          expect(await admittedChildren()).toEqual([false, false]);
          await gateway.resolveDeferred("sessions.list", undefined, {
            match: { spawnedBy: mainKey },
          });
          await gateway.resolveDeferred("sessions.list", undefined, { match: { spawnedBy: key } });
          await expect
            .poll(admittedChildren, { timeout: controlUiE2eWaitTimeoutMs })
            .toEqual([true, true]);
        }
        const context = await getControlUiContextHandle(page);
        const ticks = await context.evaluateHandle((app) => {
          let count = 0;
          const release = app.gateway.subscribeEvents((event) => {
            if (event.event === "tick") {
              count += 1;
            }
          });
          return { count: () => count, release };
        });
        await context.dispose();
        await using tickObserver = {
          readCount: () => ticks.evaluate((observation) => observation.count()),
          async [Symbol.asyncDispose]() {
            await ticks.evaluate((observation) => observation.release());
            await ticks.dispose();
          },
        };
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
        expect(await tickObserver.readCount()).toBeGreaterThanOrEqual(2);
      });
    },
  );
});
